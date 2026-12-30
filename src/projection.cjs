'use strict';

/**
 * gsd-zcode — artifact projection module.
 *
 * Reads GSD's source commands (<coreRoot>/commands/gsd/*.md), agents
 * (<coreRoot>/agents/gsd-*.md), hooks and engine from the installed
 * @opengsd/gsd-core, applies ZCode's conversions, and returns an array of
 * { relativePath, content } artifacts ready for bin/ to write under the ZCode
 * storage root.
 *
 * Design rule: gsd-core already ships first-party ZCode support (runtime
 * descriptor + agent converter). Every text transform below is therefore an
 * upstream exported function, called in the order the official `--zcode`
 * installer calls it, so an upstream fix reaches this package without an edit
 * here. The local additions each answer an observed ZCode behaviour, and each
 * says which in its own comment: `bootstrapGsdRun`, the hook config,
 * `pinShimEngineRoot`, `stampAgentModel` and the instruction-file rewrites.
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

/** Canonical runtime id, as declared in gsd-core's capability registry. */
const RUNTIME = 'zcode';
/** The runtime's config directory name (descriptor: runtime.localConfigDir). */
const DIR_NAME = '.zcode';
/** Runtime marker consumed by gsd-core's resolveActiveRuntime(). */
const RUNTIME_MARKER_RELATIVE_PATH = 'gsd-core/.gsd-runtime';
const RUNTIME_MARKER_VALUE = 'zcode';

/**
 * Hooks that ship in gsd-core but are not registered here. Product decisions:
 * GSD's npm self-update hints are dead weight — users update `gsd-zcode` through
 * npm, and the check costs a network call on every session start — and
 * gsd-context-monitor.js only injects warnings from the bridge file a statusline
 * writes, which ZCode (no statusline) never writes.
 */
const UNSUPPORTED_HOOKS = Object.freeze({
  'gsd-check-update.js': 'not applicable to a gsd-zcode install (npm self-update)',
  'gsd-check-update-worker.js': 'not applicable to a gsd-zcode install (npm self-update)',
  'gsd-context-monitor.js': 'reads a statusline bridge file that ZCode never writes',
});

/**
 * The events ZCode fires (https://zcode.z.ai/en/docs/hooks). The engine's zcode
 * descriptor still records the runtime as hook-less and declares no `hookEvents`
 * dialect, so the surface is declared here.
 */
const ZCODE_HOOK_EVENTS = Object.freeze([
  'SessionStart', 'UserPromptSubmit', 'PreToolUse', 'PermissionRequest',
  'PostToolUse', 'PostToolUseFailure', 'Stop',
]);

// ── Engine module loading ───────────────────────────────────────────────────

const engineCache = new Map();

/**
 * Load the upstream modules this projection reuses, from the installed gsd-core.
 *
 * Reading the dependency's source is the whole point of an EoS projection; this
 * module never writes. The `descriptor` is null on a gsd-core that predates ZCode
 * support — callers must fail loudly in that case.
 */
function loadEngine(coreRoot) {
  if (engineCache.has(coreRoot)) return engineCache.get(coreRoot);
  const lib = path.join(coreRoot, 'gsd-core', 'bin', 'lib');
  const registry = require(path.join(lib, 'capability-registry.cjs'));
  const entry = registry.runtimes && registry.runtimes[RUNTIME];
  const engine = Object.freeze({
    conversion: require(path.join(lib, 'runtime-artifact-conversion.cjs')),
    hooksSurface: require(path.join(lib, 'runtime-hooks-surface.cjs')),
    hostIntegration: require(path.join(lib, 'host-integration.cjs')),
    fragments: require(path.join(lib, 'workflow-fragments.cjs')),
    catalog: require(path.join(lib, 'mcp-catalog.cjs')),
    modelCatalog: require(path.join(lib, 'model-catalog.cjs')),
    roster: require(path.join(lib, 'command-roster.cjs')),
    argsTerminator: require(path.join(lib, 'args-terminator.cjs')),
    descriptor: (entry && entry.runtime) || null,
  });
  engineCache.set(coreRoot, engine);
  return engine;
}

/** Throw a clear error when the installed gsd-core predates ZCode support. */
function assertEngineSupportsZcode(coreRoot) {
  const engine = loadEngine(coreRoot);
  if (!engine.descriptor) {
    const pkg = JSON.parse(fs.readFileSync(path.join(coreRoot, 'package.json'), 'utf8'));
    throw new Error(
      `gsd-core ${pkg.version} has no "zcode" runtime descriptor — upgrade @opengsd/gsd-core.`,
    );
  }
  return engine;
}

// ── Path prefix ─────────────────────────────────────────────────────────────

/**
 * Compute the path prefix that replaces `~/.claude/`-style references in every
 * emitted body, through the engine's own `computePathPrefix` (single owner).
 *
 * Global semantics only: this EoS always installs into the ZCode storage root
 * (`~/.zcode`, `ZCODE_STORAGE_DIR`, `--root`) or a plugin cache under it, never
 * into a project tree, so `isGlobal` is always true. A root under $HOME yields
 * the `$HOME/.../` form (whose @-refs the engine restores to `~/`); any other
 * root yields its absolute posix path.
 */
function computePathPrefix({ coreRoot, root, platform = process.platform, homedir = os.homedir }) {
  const { conversion } = loadEngine(coreRoot);
  // 1.26.0 promoted computePathPrefix to a public export (ADR-4909) and dropped the old name.
  const compute = conversion.computePathPrefix || conversion._computePathPrefix;
  return compute({
    isGlobal: true,
    isOpencode: false,
    isWindowsHost: platform === 'win32',
    resolvedTarget: path.resolve(root).replace(/\\/g, '/'),
    homeDir: homedir().replace(/\\/g, '/'),
    localDirName: DIR_NAME,
  });
}

/** The directory that holds `gsd-core/`, as a path prefix spells it. */
function engineDirOf(pathPrefix) {
  return pathPrefix.replace(/\/$/, '');
}

// ── gsd_run bootstrap ───────────────────────────────────────────────────────

/** An opening fence: indentation, marker run, then the info string. */
const FENCE_OPEN_RE = /^([ \t]*)(`{3,}|~{3,})(.*)$/;
/** Fence info strings whose body is shell. An untagged fence counts as shell. */
const SHELL_FENCE_LANGUAGES = new Set(['', 'bash', 'sh', 'shell', 'zsh']);
/** `gsd_run` as a word: `gsd_run_foo` and `_gsd_run` are other identifiers. */
const GSD_RUN_CALL_RE = /(?<![\w-])gsd_run(?![\w-])/;
/** The engine shim and this bootstrap both define the function this way. */
const GSD_RUN_DEFINITION_RE = /gsd_run\s*\(\)\s*\{/;

/**
 * Make every fenced shell block that calls `gsd_run` define it first.
 *
 * ZCode's Bash tool gives every call a fresh shell — shell functions do not
 * survive from one call to the next (verified: a function defined in one call
 * is "not found" in the next) — and the host hands the engine shim no
 * CLAUDE_ENV_FILE to export PATH through. GSD's workflows and agents define
 * `gsd_run` once and then call it bare in later blocks, so on ZCode each of
 * those blocks fails with "command not found". The block brings its own
 * definition instead. A block that already carries the shim is left alone.
 *
 * @param {string} content Markdown with fenced code blocks
 * @param {string} engineDir Directory that holds `gsd-core/` — a shell-usable
 *   spelling (`$HOME/.zcode`, a plugin cache under it, or an absolute path)
 * @returns {string}
 */
function bootstrapGsdRun(content, engineDir) {
  const tools = `${engineDir.replace(/\/$/, '')}/gsd-core/bin/gsd-tools.cjs`;
  const bootstrap = `GSD_TOOLS="${tools}"; gsd_run() { node "$GSD_TOOLS" "$@"; }`;
  const lines = content.split('\n');
  const out = [];
  let fence = null;

  const flush = (closingLine) => {
    const { openLine, indent, lang, body } = fence;
    fence = null;
    out.push(openLine);
    const text = body.join('\n');
    if (SHELL_FENCE_LANGUAGES.has(lang) && GSD_RUN_CALL_RE.test(text) && !GSD_RUN_DEFINITION_RE.test(text)) {
      // Joining on '\n' leaves a CR at each CRLF line end; keep the inserted line consistent.
      out.push(indent + bootstrap + (openLine.endsWith('\r') ? '\r' : ''));
    }
    out.push(...body);
    if (closingLine !== undefined) out.push(closingLine);
  };

  for (const line of lines) {
    const bare = line.replace(/\r$/, '');
    if (fence === null) {
      const open = FENCE_OPEN_RE.exec(bare);
      if (open === null) {
        out.push(line);
        continue;
      }
      fence = {
        openLine: line,
        indent: open[1],
        marker: open[2][0],
        length: open[2].length,
        lang: open[3].trim().split(/\s+/)[0].toLowerCase(),
        body: [],
      };
      continue;
    }
    const close = new RegExp(`^[ \\t]*\\${fence.marker}{${fence.length},}[ \\t]*$`).exec(bare);
    if (close === null) fence.body.push(line);
    else flush(line);
  }
  // An unterminated fence still reads as a block; treat it the same way.
  if (fence !== null) flush();
  return out.join('\n');
}

// ── Commands ────────────────────────────────────────────────────────────────

/**
 * Project one gsd-core slash command into `commands/gsd-<stem>.md`.
 *
 * Upstream's zcode layout declares `converter: null` for commands: the source
 * file ships as-is and receives only the runtime rewrites, which put its @-refs
 * on the ZCode home.
 */
function projectCommand(stem, content, ctx) {
  const name = `gsd-${stem}`;
  let converted = ctx.engine.conversion._applyRuntimeRewrites(content, RUNTIME, ctx.pathPrefix, ctx.isGlobal);
  converted = bootstrapGsdRun(converted, engineDirOf(ctx.pathPrefix));
  return { relativePath: `commands/${name}.md`, content: converted };
}

// ── Skills ──────────────────────────────────────────────────────────────────

/**
 * Project one command source into `skills/gsd-<stem>/SKILL.md`.
 *
 * Skills are derived from the COMMAND sources through the converter the zcode
 * descriptor names, exactly as the official installer does.
 */
function projectSkill(stem, content, ctx) {
  const { conversion, roster } = ctx.engine;
  const name = `gsd-${stem}`;
  let converted = conversion.convertClaudeCommandToClaudeSkill(content, name, RUNTIME, roster.readGsdCommandNames());
  converted = conversion._applyRuntimeRewrites(converted, RUNTIME, ctx.pathPrefix, ctx.isGlobal);
  converted = bootstrapGsdRun(converted, engineDirOf(ctx.pathPrefix));
  return { relativePath: `skills/${name}/SKILL.md`, content: converted };
}

/** Iterate <coreRoot>/commands/gsd and project every .md through `project`. */
function eachCommandSource(coreRoot, project, ctx) {
  const commandsDir = path.join(coreRoot, 'commands', 'gsd');
  if (!fs.existsSync(commandsDir)) return [];
  const engine = assertEngineSupportsZcode(coreRoot);
  const artifacts = [];
  for (const entry of fs.readdirSync(commandsDir).sort()) {
    if (!entry.endsWith('.md') || entry.endsWith('.compact.md')) continue;
    const stem = entry.slice(0, -'.md'.length);
    const content = fs.readFileSync(path.join(commandsDir, entry), 'utf8');
    artifacts.push(project(stem, content, { ...ctx, engine }));
  }
  return artifacts;
}

// ── Agents ──────────────────────────────────────────────────────────────────

/**
 * Pin a subagent definition to a model and reasoning level.
 *
 * ZCode reads a subagent's model from its definition: the Agent tool carries no
 * per-call model, and a definition without `model:` inherits the session
 * model. `thoughtLevel` has to travel with `model` — a definition that names a
 * model without a reasoning level is refused when dispatched.
 *
 * @param {string} content agent Markdown with a frontmatter block
 * @param {{ model: string, thoughtLevel: string }|null|undefined} selection
 * @returns {string} unchanged without a selection or a frontmatter block
 */
function stampAgentModel(content, selection) {
  if (!selection) return content;
  const lines = content.split('\n');
  if (lines[0]?.trim() !== '---') return content;
  const end = lines.findIndex((line, index) => index > 0 && line.trim() === '---');
  if (end < 0) return content;
  // Lines are split on \n, so a CRLF line still ends with \r.
  const eolOf = (index) => (lines[index].endsWith('\r') ? '\r' : '');
  const added = [];
  for (const [key, line] of [['model', `model: ${selection.model}`], ['thoughtLevel', `thoughtLevel: ${selection.thoughtLevel}`]]) {
    const keyLine = new RegExp(`^${key}\\s*:`);
    const at = lines.findIndex((candidate, index) => index > 0 && index < end && keyLine.test(candidate));
    if (at === -1) added.push(line + eolOf(end));
    else lines[at] = line + eolOf(at);
  }
  lines.splice(end, 0, ...added);
  return lines.join('\n');
}

/**
 * Project one agent source into `agents/gsd-<name>.md`.
 *
 * Mirrors `stageAgentsForRuntimeWithConverter`'s descriptor path for a runtime
 * with no agent frontmatter extensions and no user agent-tool grants. The
 * frontmatter is kept — ZCode reads `tools:` (an omitted list means every
 * tool) — minus the `mcp__*` grants the zcode converter strips: ZCode's
 * dispatcher treats each as a required MCP server and fails the spawn when it
 * is not connected. An agent `ctx.agentModels` names is then pinned to its
 * model (`stampAgentModel`).
 */
function projectAgent(fileName, content, ctx) {
  const { conversion, fragments, roster } = ctx.engine;
  const sourcePath = path.join(ctx.coreRoot, 'agents', fileName);
  let body = fragments.composeWorkflow(content, { sourcePath });
  body = conversion.applyAgentPathRewrites(body, RUNTIME, ctx.pathPrefix);
  body = conversion.processAttribution(body, undefined);
  body = conversion._shieldAgentConverterPrefix(body, RUNTIME, ctx.pathPrefix, (shielded) =>
    conversion.convertClaudeAgentToZcodeAgent(shielded, ctx.isGlobal));
  body = conversion.normalizeAgentBodyForRuntime(body, RUNTIME, roster.readGsdCommandNames());
  body = stampAgentModel(body, ctx.agentModels?.[fileName.replace(/\.md$/, '')]);
  body = retargetInstructionFile(body);
  body = bootstrapGsdRun(body, engineDirOf(ctx.pathPrefix));
  return { relativePath: `agents/${fileName}`, content: body };
}

/**
 * The agents a projection ships, by catalog id (`gsd-planner`).
 *
 * `.compact.md` variants are skipped: they share their full agent's frontmatter
 * `name`, and ZCode registers a subagent by that name — for a plugin it drops the
 * bare name outright when two definitions share it, which breaks every
 * `subagent_type="gsd-<name>"` dispatch.
 */
function agentIds(coreRoot) {
  const agentsDir = path.join(coreRoot, 'agents');
  if (!fs.existsSync(agentsDir)) return [];
  return fs.readdirSync(agentsDir).sort()
    .filter((entry) => entry.startsWith('gsd-') && entry.endsWith('.md') && !entry.endsWith('.compact.md'))
    .map((entry) => entry.replace(/\.md$/, ''));
}

/**
 * Project every agent a projection ships (see `agentIds`).
 *
 * @param {{ agentModels?: Record<string, { model: string, thoughtLevel: string }> }} opts
 *   `agentModels` is keyed by agent id (`gsd-planner`); an agent it does not
 *   name inherits the session model.
 */
function buildAgentArtifacts({ coreRoot, pathPrefix, isGlobal = true, agentModels }) {
  const engine = assertEngineSupportsZcode(coreRoot);
  return agentIds(coreRoot).map((agent) => {
    const fileName = `${agent}.md`;
    const content = fs.readFileSync(path.join(coreRoot, 'agents', fileName), 'utf8');
    return projectAgent(fileName, content, { coreRoot, pathPrefix, isGlobal, engine, agentModels });
  });
}

// ── Engine bundle ───────────────────────────────────────────────────────────

/** Extensions treated as text when bundling the engine; binaries are skipped. */
const GSD_CORE_TEXT_EXTENSIONS = new Set(['.md', '.cjs', '.js', '.json', '.sh', '.txt', '.yaml', '.yml', '.cts']);

/** Extensionless engine files that are text and belong in the bundle. */
const GSD_CORE_BARE_TEXT_FILES = new Set(['bin/gsd_run']);

/**
 * The official installer's transform for ONE engine `.md` file, in its order:
 *   composeWorkflow (gsd:section markers) → args nonce → runtime-note filter
 *   → spec-tree path rewrite → attribution → non-Claude runtime defaults
 *   → /gsd:<cmd> → /gsd-<cmd> normalization.
 * `.cjs`/`.js` files are copied verbatim: the engine natively knows the `zcode`
 * runtime, so rewriting its code would corrupt it.
 */
function transformEngineMarkdown(content, absolutePath, ctx) {
  const { conversion, fragments, catalog, argsTerminator, roster } = ctx.engine;
  let out = content;
  if (catalog.shouldCompose(absolutePath)) {
    out = fragments.composeWorkflow(out, { sourcePath: absolutePath });
  }
  out = argsTerminator.stampInstalledContent(out);
  out = conversion.filterRuntimeNotesForTarget(out, RUNTIME);
  const rewritePaths = (body) => conversion._rewriteSpecTreeConfigDirForms(body, ctx.pathPrefix, DIR_NAME);
  out = conversion._isRelativePathPrefix(ctx.pathPrefix)
    ? conversion._withShellDefaultsPreserved(out, rewritePaths)
    : rewritePaths(out);
  out = conversion.processAttribution(out, undefined);
  out = conversion._stampNonClaudeRuntimeDefaults(out, RUNTIME);
  out = conversion.normalizeAgentBodyForRuntime(out, RUNTIME, roster.readGsdCommandNames());
  return bootstrapGsdRun(out, engineDirOf(ctx.pathPrefix));
}

/**
 * Recursively bundle the gsd-core/ runtime directory (bin, references,
 * workflows, contexts, templates) into artifacts.
 *
 * The engine has to travel with the projection: every projected workflow opens
 * with a `gsd_run` shim that resolves `<configDir>/gsd-core/bin/gsd-tools.cjs`
 * first, so shipping commands and agents without the engine leaves every
 * workflow unable to reach it.
 */
function buildEngineArtifacts({ coreRoot, pathPrefix, isGlobal = true }) {
  const gsdCoreDir = path.join(coreRoot, 'gsd-core');
  if (!fs.existsSync(gsdCoreDir)) return [];
  const engine = assertEngineSupportsZcode(coreRoot);
  const artifacts = [];
  const walk = (dir) => {
    const entries = fs.readdirSync(dir, { withFileTypes: true })
      .sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full);
        continue;
      }
      const rel = path.relative(gsdCoreDir, full).split(path.sep).join('/');
      if (!GSD_CORE_TEXT_EXTENSIONS.has(path.extname(entry.name).toLowerCase())
        && !GSD_CORE_BARE_TEXT_FILES.has(rel)) continue;
      let content = fs.readFileSync(full, 'utf8');
      if (entry.name.endsWith('.md')) {
        content = transformEngineMarkdown(content, full, { engine, pathPrefix, isGlobal });
      }
      artifacts.push({
        relativePath: path.join('gsd-core', rel).split(path.sep).join('/'),
        content,
      });
    }
  };
  walk(gsdCoreDir);

  const version = buildVersionArtifact({ coreRoot });
  if (version) artifacts.push(version);
  return artifacts;
}

/** The installed gsd-core package version ('' when absent). */
function readPackageVersion({ coreRoot }) {
  const pkgPath = path.join(coreRoot, 'package.json');
  if (!fs.existsSync(pkgPath)) return '';
  const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
  return typeof pkg.version === 'string' ? pkg.version : '';
}

/**
 * The command and agent SOURCES, verbatim, under the engine directory.
 *
 * The engine reads its own copies at runtime — command-roster.cjs and init.cjs
 * resolve `gsd-core/commands/gsd/` and `gsd-core/agents/` — and /gsd-surface
 * re-emits an install from them. The official installer ships them unconverted,
 * so nothing here is rewritten or bootstrapped.
 */
function buildEngineSourceArtifacts({ coreRoot }) {
  const artifacts = [];
  for (const [sourceDir, targetDir, fileFilter] of [
    [path.join(coreRoot, 'commands', 'gsd'), 'commands/gsd', (name) => name.endsWith('.md')],
    [path.join(coreRoot, 'agents'), 'agents', (name) => name.startsWith('gsd-') && name.endsWith('.md')],
  ]) {
    if (!fs.existsSync(sourceDir)) continue;
    for (const entry of fs.readdirSync(sourceDir).sort()) {
      if (!fileFilter(entry)) continue;
      artifacts.push({
        relativePath: `gsd-core/${targetDir}/${entry}`,
        content: fs.readFileSync(path.join(sourceDir, entry), 'utf8'),
      });
    }
  }
  return artifacts;
}

/**
 * `gsd-core/VERSION`, written the way the official installer writes it (no
 * trailing newline). The engine reads it first for every version gate; without
 * it update-context reports 0.0.0 and /gsd-update treats the install as missing.
 */
function buildVersionArtifact({ coreRoot }) {
  const version = readPackageVersion({ coreRoot });
  if (!version) return null;
  return { relativePath: 'gsd-core/VERSION', content: version };
}

/**
 * The runtime marker as a single artifact, for both install modes.
 *
 * Declaring `zcode` keeps the engine's self-identification honest: the chain
 * (`GSD_RUNTIME` → `config.runtime` → marker → `claude`) resolves the runtime
 * whose registry entry carries ZCode's dispatch capability. Without it the
 * engine would fall through to `claude` and answer `harness-worktree` with a
 * dispatch flag ZCode's Agent tool does not take.
 */
function buildRuntimeMarkerArtifact() {
  return {
    relativePath: RUNTIME_MARKER_RELATIVE_PATH,
    content: `${RUNTIME_MARKER_VALUE}\n`,
  };
}

// ── Package-root scripts closure ────────────────────────────────────────────

/**
 * Locate the `require(...)` calls in a source file. Each hit records whether the
 * call sits at module top level (no leading whitespace) or inside a block —
 * gsd-core's convention is that dependencies reachable outside hooks/ are
 * wrapped in try/catch, so an indented external require degrades instead of
 * crashing. Commented-out requires are ignored.
 */
function relativeRequires(source) {
  const lines = source.split('\n');
  const calls = [];
  const re = /require\(\s*['"]([^'"]+)['"]\s*\)/g;
  let match;
  while ((match = re.exec(source)) !== null) {
    const request = match[1];
    if (!request.startsWith('.')) continue;
    const lineNo = source.slice(0, match.index).split('\n').length;
    const line = lines[lineNo - 1] || '';
    if (/^\s*(\/\/|\*|\/\*)/.test(line)) continue;
    calls.push({ request, topLevel: !/^\s/.test(line) });
  }
  return calls;
}

/** Resolve a relative require against `fromFile`, tolerating a missing extension. */
function resolveRequire(fromFile, request) {
  const base = path.resolve(path.dirname(fromFile), request);
  const candidates = [base, `${base}.js`, `${base}.cjs`, `${base}.mjs`, path.join(base, 'index.js')];
  for (const candidate of candidates) {
    if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) return candidate;
  }
  return null;
}

/** True when `child` lives under `parent` (strictly, not equal). */
function isInside(child, parent) {
  const rel = path.relative(parent, child);
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
}

/**
 * Extract relative require() specifiers from a CommonJS source file, including
 * the `require(path.join(__dirname, '..', ...))` form the engine uses to reach
 * the package root.
 * @returns {string[]} specifiers that start with `./` or `../`
 */
function extractRelativeRequires(file) {
  const source = fs.readFileSync(file, 'utf8');
  const refs = relativeRequires(source).map((call) => call.request);
  const stripped = source
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/(^|[^:])\/\/.*$/gm, '$1');
  for (const m of stripped.matchAll(/require\(([^;\n]*?__dirname[^;\n]*?)\)/g)) {
    const parts = [...m[1].matchAll(/['"]([^'"]+)['"]/g)].map((part) => part[1]);
    if (parts.length > 0) refs.push(path.join(...parts));
  }
  return refs;
}

/**
 * Discover package-root scripts/ files the engine reaches at runtime.
 *
 * gsd-core/ is not self-contained: several engine modules require() files at the
 * package root — e.g. command-roster.cjs → scripts/fix-slash-commands.cjs (the
 * lazy paths behind /gsd-surface) and undo-commit-selection.cjs →
 * scripts/release-notes/conventional-title.cjs. Seeds are every require() call
 * site inside gsd-core/ that resolves under <coreRoot>/scripts/, plus
 * scripts/changeset/cli.cjs (referenced by workflows/update.md as
 * $GSD_DIR/scripts/changeset/cli.cjs); seeds expand through their relative
 * require closure.
 *
 * @returns {string[]} scripts/-relative paths, sorted
 */
function discoverPackageScripts({ coreRoot }) {
  const coreDir = path.join(coreRoot, 'gsd-core');
  const scriptsDir = path.join(coreRoot, 'scripts');
  if (!fs.existsSync(coreDir) || !fs.existsSync(scriptsDir)) return [];

  const seen = new Set();
  const result = new Set();
  const queue = [];
  const enqueue = (abs) => {
    if (!isInside(abs, scriptsDir) || seen.has(abs)) return;
    seen.add(abs);
    queue.push(abs);
    result.add(path.relative(scriptsDir, abs).split(path.sep).join('/'));
  };

  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === 'node_modules') continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full);
        continue;
      }
      if (!/\.(c?js|mjs)$/.test(entry.name)) continue;
      for (const ref of extractRelativeRequires(full)) {
        const target = resolveRequire(full, ref);
        if (target) enqueue(target);
      }
    }
  };
  walk(coreDir);

  const changesetCli = path.join(scriptsDir, 'changeset', 'cli.cjs');
  if (fs.existsSync(changesetCli)) enqueue(changesetCli);

  while (queue.length > 0) {
    const file = queue.shift();
    for (const ref of extractRelativeRequires(file)) {
      const target = resolveRequire(file, ref);
      if (target) enqueue(target);
    }
  }
  return [...result].sort();
}

/** Ship the package-root scripts/ closure verbatim (the engine knows zcode). */
function buildScriptsArtifacts({ coreRoot }) {
  const scriptsDir = path.join(coreRoot, 'scripts');
  return discoverPackageScripts({ coreRoot }).map((rel) => ({
    relativePath: `scripts/${rel}`,
    content: fs.readFileSync(path.join(scriptsDir, rel), 'utf8'),
  }));
}

// ── Hooks ───────────────────────────────────────────────────────────────────

/**
 * Discover which hook scripts to ship, derived from the engine's own hook
 * tables (the same frozen data tables the official settings.json installer
 * consumes) plus every hooks/ file the engine requires directly.
 *
 * A seed is shipped when it is portable: no module-top-level require() that
 * resolves outside the projection's own bundle (hooks/ or the bundled
 * gsd-core/). Such a require could not be satisfied from the installed tree and
 * would throw while loading.
 *
 * @returns {{ scripts: string[], skipped: Array<{file: string, reason: string}> }}
 *   `scripts` are hooks/-relative paths, including lib helpers, sorted.
 */
function discoverHookScripts({ coreRoot }) {
  const engine = assertEngineSupportsZcode(coreRoot);
  const hooksDir = path.join(coreRoot, 'hooks');
  const gsdCoreDir = path.join(coreRoot, 'gsd-core');
  const scripts = [];
  const skipped = [];
  if (!fs.existsSync(hooksDir)) return { scripts, skipped };

  const seeds = new Set();
  for (const row of [...engine.hooksSurface.SETTINGS_JSON_HOOK_ROWS, ...engine.hooksSurface.SETTINGS_JSON_EXTENDED_ROWS]) {
    if (row && typeof row.file === 'string') seeds.add(row.file);
  }

  // Engine modules read hooks/lib helpers directly even though no hooks config
  // mentions them — gsd-tools.cjs requires hooks/lib/isolation-sentinel.js for
  // dispatch-isolation records. Seed those files too.
  const seedEngineHookRefs = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === 'node_modules') continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        seedEngineHookRefs(full);
        continue;
      }
      if (!/\.(c?js|mjs)$/.test(entry.name)) continue;
      for (const ref of extractRelativeRequires(full)) {
        const target = resolveRequire(full, ref);
        if (target && isInside(target, hooksDir)) {
          seeds.add(path.relative(hooksDir, target).split(path.sep).join('/'));
        }
      }
    }
  };
  if (fs.existsSync(gsdCoreDir)) seedEngineHookRefs(gsdCoreDir);

  const accepted = new Set();
  const rejected = new Set();
  const queue = [...seeds].sort();
  while (queue.length > 0) {
    const file = queue.shift();
    if (accepted.has(file) || rejected.has(file)) continue;
    if (Object.hasOwn(UNSUPPORTED_HOOKS, file)) {
      rejected.add(file);
      skipped.push({ file, reason: UNSUPPORTED_HOOKS[file] });
      continue;
    }

    const abs = path.join(hooksDir, file);
    if (!fs.existsSync(abs)) {
      rejected.add(file);
      skipped.push({ file, reason: 'declared by the engine hook tables but absent from gsd-core' });
      continue;
    }

    const source = fs.readFileSync(abs, 'utf8');
    const calls = relativeRequires(source);
    const blocker = calls.find((call) => {
      if (!call.topLevel) return false;
      const target = resolveRequire(abs, call.request);
      if (!target) return true;
      // The projection ships the whole engine, so a top-level require into
      // gsd-core/ (e.g. ensure-runtime-build.cjs) is satisfiable.
      return !isInside(target, hooksDir) && !isInside(target, gsdCoreDir);
    });
    if (blocker) {
      rejected.add(file);
      skipped.push({
        file,
        reason: `top-level require('${blocker.request}') resolves outside the bundled tree`,
      });
      continue;
    }

    accepted.add(file);
    for (const call of calls) {
      const target = resolveRequire(abs, call.request);
      if (target && isInside(target, hooksDir)) {
        queue.push(path.relative(hooksDir, target).split(path.sep).join('/'));
      }
    }
    // Sibling scripts loaded at runtime, e.g.
    // `path.join(__dirname, 'gsd-check-update-worker.js')`. Only path-building
    // sites count: bare filenames in comments or messages are not dependencies.
    const siblingRe =
      /(?:path\.(?:join|resolve)\(\s*__dirname\s*,|__dirname\s*\+)\s*['"]([^'"]+\.(?:c?js|mjs|sh))['"]/g;
    let sibling;
    while ((sibling = siblingRe.exec(source)) !== null) {
      if (fs.existsSync(path.join(hooksDir, sibling[1]))) queue.push(sibling[1]);
    }
    // Shell hooks locate helpers through quoted paths such as
    // REBUILD_SCRIPT="$HOOK_DIR/lib/gsd-graphify-rebuild.sh" — invisible to
    // require() analysis, and the hook degrades to a silent no-op when absent.
    const shellLibRe = /["'][^"']*\/lib\/([A-Za-z0-9._-]+\.sh)["']/g;
    let lib;
    while ((lib = shellLibRe.exec(source)) !== null) {
      if (fs.existsSync(path.join(hooksDir, 'lib', lib[1]))) queue.push(`lib/${lib[1]}`);
    }
  }

  return { scripts: [...accepted].sort(), skipped };
}

/**
 * The official installer's per-file transform for a staged hook script.
 *
 * Top-level `.js`/`.cjs` hooks carry Claude-flavoured literals and the
 * `{{GSD_VERSION}}` header placeholder; `.sh` hooks carry the placeholder only;
 * nested files (hooks/lib/*) are copied verbatim, exactly as the installer's
 * recursive branch does. `.zcode` is the descriptor's config directory name.
 */
function transformHookScript(content, { relativePath, version }) {
  const isTopLevelJs = !relativePath.includes('/') && /\.c?js$/.test(relativePath);
  if (isTopLevelJs) {
    let out = content
      .replace(/'\.claude'/g, "'.zcode'")
      .replace(/\/\.claude\//g, '/.zcode/')
      .replace(/\.claude\//g, '.zcode/');
    // User-facing command suggestions inside hook messages ("use /gsd:quick")
    // must name the flat command this install actually registers. Only the
    // slash-prefixed form is rewritten; hook code itself is untouched.
    out = out.replace(/\/gsd:/g, '/gsd-');
    return out.replace(/\{\{GSD_VERSION\}\}/g, version);
  }
  if (relativePath.endsWith('.sh')) return content.replace(/\{\{GSD_VERSION\}\}/g, version);
  return content;
}

/**
 * Return the discovered hook scripts and their helpers as artifacts.
 * Shipping an entry script without its hooks/lib/ closure produces
 * MODULE_NOT_FOUND the first time a hook fires. The `{{GSD_VERSION}}` stamp keeps
 * stale-hook detection working across upgrades.
 */
function buildHookArtifacts({ coreRoot }) {
  const hooksDir = path.join(coreRoot, 'hooks');
  assertEngineSupportsZcode(coreRoot);
  const { scripts } = discoverHookScripts({ coreRoot });
  const version = readPackageVersion({ coreRoot });
  return scripts.map((rel) => ({
    relativePath: `hooks/${rel}`,
    content: transformHookScript(fs.readFileSync(path.join(hooksDir, rel), 'utf8'), { relativePath: rel, version }),
  }));
}

/** `hooks/package.json` in CommonJS mode (upstream ships the same file). */
function buildHooksPackageJsonArtifact() {
  return { relativePath: 'hooks/package.json', content: '{"type":"commonjs"}\n' };
}

/**
 * The environment the engine's runner resolvers see. ZCode hands its own Git
 * Bash to Claude-compatible tools as CLAUDE_CODE_GIT_BASH_PATH; the engine's
 * resolver reads only GSD_BASH_PATH, so one bridges to the other.
 */
function runnerEnv(env = process.env) {
  return { ...env, GSD_BASH_PATH: env.GSD_BASH_PATH || env.CLAUDE_CODE_GIT_BASH_PATH };
}

/** The install-time node as a plain path (the engine's resolver returns a quoted token). */
function nodeRunner(hooksSurface, opts) {
  const quoted = hooksSurface.resolveNodeRunner(opts);
  return quoted === null ? null : JSON.parse(quoted);
}

/**
 * Build the GSD hook registrations, from the engine's frozen hook tables — the
 * same data the official installer registers — gated by:
 *   - the events ZCode fires (ZCODE_HOOK_EVENTS);
 *   - the set of scripts the projection actually ships, so the config can never
 *     point at a file that was not written (this is what drops the
 *     UNSUPPORTED_HOOKS).
 *
 * Every entry is a `process` hook: ZCode starts it as argv, no shell. The
 * engine's own command for a JS hook is a POSIX `$(for n in … done)` wrapper
 * that resolves node at fire time — correct where hooks run under sh, but
 * ZCode hands a `command` hook to the system shell, which on Windows is not a
 * POSIX one. So the runner is resolved here instead, at install time: the
 * node that ran the installer (a GUI-launched host need not have node on PATH)
 * and the bash the engine's Git-Bash policy finds. A hook whose runner cannot
 * be resolved is reported in `unregistered` rather than dropped silently.
 *
 * @param {{ coreRoot: string, hookRoot: string, platform?: string, env?: object, execPath?: string }} opts
 *   `hookRoot` is the directory that holds `hooks/`, as the hook process will
 *   see it: the install root's real path (traditional — a process hook expands
 *   nothing, so `$HOME` is no good) or `${ZCODE_PLUGIN_ROOT}` (plugin —
 *   ZCode substitutes the variable in arguments before execution).
 * @returns {{ hooks: object, unregistered: Array<{file: string, reason: string}> }}
 *   `hooks` is keyed by event, each holding `{ matcher?, hooks: [...] }`
 *   groups — the shape of both `hooks/hooks.json` and the config file's
 *   `hooks.events`.
 */
function buildHooksConfig({ coreRoot, hookRoot, platform = process.platform, env = process.env, execPath = process.execPath }) {
  const engine = assertEngineSupportsZcode(coreRoot);
  const shipped = new Set(discoverHookScripts({ coreRoot }).scripts);
  const allowed = new Set(ZCODE_HOOK_EVENTS);
  const contextual = { SessionStart: 'SessionStart', post: 'PostToolUse', pre: 'PreToolUse' };

  const config = {};
  const unregistered = [];
  const rows = [...engine.hooksSurface.SETTINGS_JSON_HOOK_ROWS, ...engine.hooksSurface.SETTINGS_JSON_EXTENDED_ROWS];
  for (const row of rows) {
    if (!row || typeof row.file !== 'string') continue;
    const event = contextual[row.event] || row.event;
    if (!allowed.has(event)) continue;
    if (!shipped.has(row.file)) continue;

    const isShell = row.file.endsWith('.sh');
    const runner = isShell
      ? engine.hooksSurface.resolveBashExecutable({ platform, env: runnerEnv(env) })
      : nodeRunner(engine.hooksSurface, { execPath });
    if (!runner) {
      unregistered.push({ file: row.file, reason: `no ${isShell ? 'Git Bash' : 'node'} runner could be resolved on ${platform}` });
      continue;
    }
    const hook = { type: 'process', command: runner, args: [`${hookRoot.replace(/\/$/, '')}/hooks/${row.file}`] };
    const timeout = row.timeout === 'blocking' ? engine.hooksSurface.BLOCKING_GUARD_TIMEOUT_S : row.timeout;
    if (timeout !== undefined) hook.timeoutMs = timeout * 1000;
    const group = row.matcher === undefined ? { hooks: [hook] } : { matcher: row.matcher, hooks: [hook] };
    (config[event] || (config[event] = [])).push(group);
  }
  return { hooks: config, unregistered };
}

// ── Nonce handling ──────────────────────────────────────────────────────────

/**
 * Arm the per-install typed-text terminator nonce before building artifacts
 * (upstream #5637 hardening: a shipped literal terminator can be forged by the
 * typed text; each install stamps `<TERMINATOR>_<nonce>`).
 *
 * `reuse` is true only for a root under the user's home: a clone/committed tree
 * must never seed a nonce that would be adopted. Reuse keeps a reinstall's bytes
 * identical, so the hash-protected manifest stays quiet.
 */
function withArgsNonce({ coreRoot, root, reuse }, fn) {
  const engine = loadEngine(coreRoot);
  engine.argsTerminator.armArgsNonce(reuse ? root : undefined, reuse === true);
  try {
    return fn();
  } finally {
    engine.argsTerminator.disarmArgsNonce();
  }
}

/** True when `root` is the user's home directory or below it. */
function isUnderHome(root, homedir = os.homedir()) {
  const rel = path.relative(path.resolve(homedir), path.resolve(root));
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

/** Should a reinstall reuse the installed args nonce for this root? */
function shouldReuseArgsNonce(root, homedir = os.homedir()) {
  return isUnderHome(root, homedir);
}

// ── Executable bits ─────────────────────────────────────────────────────────

/** Artifacts the host may exec directly: shell hooks and the engine launcher. */
function isExecutableArtifact(relativePath) {
  return /(^|\/)bin\/gsd_run$/.test(relativePath) || relativePath.endsWith('.sh');
}

// ── Shim engine root ─────────────────────────────────────────────────────────

/** The engine shim's project-root assignment, exactly as gsd-core ships it. */
const SHIM_RUNTIME_ROOT_SOURCE =
  '_GSD_RUNTIME_ROOT="${RUNTIME_DIR:-$(git rev-parse --show-toplevel 2>/dev/null || pwd)}"';
/** The shim's first candidate: the project root's own engine. */
const SHIM_PROJECT_ENGINE_CANDIDATE = '"${_GSD_RUNTIME_ROOT}/gsd-core/bin/${_GSD_SHIM_NAME}"';
/** The shim's first resolution branch, as shipped. */
const SHIM_AT_CALL_SOURCE = `if _gsd_at ${SHIM_PROJECT_ENGINE_CANDIDATE}`;
/**
 * The one engine location the shim reaches unaided: its runtime-home list
 * probes `$HOME/.zcode`. (The list's other zcode entry reads a
 * `ZCODE_CONFIG_DIR` that ZCode never sets — the real variable is
 * `ZCODE_STORAGE_DIR`.)
 */
const SHIM_HOME_PREFIX = '$HOME/.zcode/';

/**
 * Point every engine shim at a fixed engine root.
 *
 * The shim resolves `gsd-tools.cjs` through the project root, then each
 * runtime's config dir, then a `gsd_run` on PATH. A storage root other than
 * `~/.zcode` and a plugin's versioned cache are none of those, so the first
 * block of every workflow would `exit 1` before anything ran. Two literal
 * patches, applied only where the real shim exists:
 *   1. after the project-root assignment, add `_GSD_ENGINE_ROOT="<engineRoot>"`;
 *   2. prepend that root to the first `_gsd_at` candidate list.
 * `_GSD_RUNTIME_ROOT` keeps its meaning — workflows pass it as `--cwd`.
 *
 * Content files only: the literals live in Markdown and in the launcher
 * snippet, never in engine code, which must stay byte-identical.
 *
 * @param {string} engineRoot Directory that holds `gsd-core/`, shell-usable
 *   (`$HOME/...` or an absolute posix path)
 */
function pinShimEngineRoot(artifact, engineRoot) {
  if (!/\.(md|sh)$/.test(artifact.relativePath)) return artifact;
  if (!artifact.content.includes(SHIM_AT_CALL_SOURCE)) return artifact;
  const engine = engineRoot.replace(/\/$/, '');
  return {
    ...artifact,
    content: artifact.content
      .split(SHIM_RUNTIME_ROOT_SOURCE)
      .join(`${SHIM_RUNTIME_ROOT_SOURCE}; _GSD_ENGINE_ROOT="${engine}"`)
      .split(SHIM_AT_CALL_SOURCE)
      .join(`if _gsd_at "\${_GSD_ENGINE_ROOT}/gsd-core/bin/\${_GSD_SHIM_NAME}" ${SHIM_PROJECT_ENGINE_CANDIDATE}`),
  };
}

// ── Instruction file ─────────────────────────────────────────────────────────

/**
 * The workflow that decides where a new project's conventions go, and the
 * argument through which it asks the engine. gsd-core derives the runtime from
 * hard-coded branches (codex, antigravity, opencode, trae — else claude), so on
 * ZCode the answer is `.claude/CLAUDE.md`, a file ZCode never loads. Everything
 * here is installed for ZCode, so the runtime is not in doubt.
 */
const NEW_PROJECT_WORKFLOW_PATH = 'gsd-core/workflows/new-project.md';
const DERIVED_RUNTIME_ARG = 'project-instruction-file --runtime "$RUNTIME"';
const ZCODE_RUNTIME_ARG = `project-instruction-file --runtime ${RUNTIME}`;

/**
 * Resolve the instruction file as this runtime's in the new-project workflow,
 * and name ZCode in its runtime enumeration.
 *
 * Content only, and only while gsd-core's literal is still where it was. The
 * enumeration is cosmetic next to the pinned query — `getProjectInstructionFile`
 * already answers `AGENTS.md` for ZCode — but a model reading the list would
 * otherwise see only the other AGENTS.md runtimes and infer a Claude-shaped
 * install.
 */
function pinInstructionFileRuntime(artifact) {
  if (artifact.relativePath !== NEW_PROJECT_WORKFLOW_PATH) return artifact;
  let content = artifact.content;
  if (content.includes(DERIVED_RUNTIME_ARG)) content = content.split(DERIVED_RUNTIME_ARG).join(ZCODE_RUNTIME_ARG);
  content = content.replace(/`AGENTS\.md` for codex\/opencode\/kilo\/kimi/g, '`AGENTS.md` for codex/opencode/kilo/kimi/zcode');
  return content === artifact.content ? artifact : { ...artifact, content };
}

/**
 * Claude's instruction file as GSD's text spells it once the upstream path
 * rewrites are through: the bare name, and the config-dir form relative to a
 * project (`./.zcode/CLAUDE.md`). The `$HOME/.zcode/` form is deliberately not
 * matched — there the directory is right and only the file name is wrong.
 */
const CLAUDE_MD_RE = new RegExp(`\\./${DIR_NAME.replace(/\./g, '\\.')}/CLAUDE\\.md|CLAUDE\\.md`, 'g');

/**
 * Name the instruction file ZCode loads where GSD's text names Claude's.
 *
 * ZCode loads `AGENTS.md` and never `CLAUDE.md`, and injects the workspace one
 * into every subagent by default. GSD's agents still key their convention
 * checks on the file — "If `./CLAUDE.md` exists…" — so left alone those checks
 * are skipped on ZCode. This is the replacement gsd-core's codex and kimi
 * converters make for agents.
 */
function retargetInstructionFile(content) {
  return content.replace(CLAUDE_MD_RE, 'AGENTS.md');
}

/**
 * `/gsd-profile-user` names the file it writes in its options and summaries,
 * while the engine picks the real one by runtime. These three carry its labels.
 * The read-side mentions in other workflows are left alone: the primary session
 * has AGENTS.md injected already.
 */
const INSTRUCTION_FILE_LABEL_PATHS = new Set([
  'commands/gsd-profile-user.md',
  'skills/gsd-profile-user/SKILL.md',
  'gsd-core/workflows/profile-user.md',
]);

// ── Full projection ─────────────────────────────────────────────────────────

/**
 * Build every artifact a projection writes, for either install mode.
 *
 * @param {{ coreRoot: string, pathPrefix: string, isGlobal?: boolean, agentModels?: object }} opts
 *   `pathPrefix` is what every `~/.claude/`-style reference becomes: the
 *   storage root (traditional) or the plugin cache ZCode will run from.
 *   `agentModels` is a model plan (src/models.cjs); without it no agent is
 *   pinned and the output is the official installer's.
 * @returns {Array<{ relativePath: string, content: string }>}
 */
function buildProjectionArtifacts({ coreRoot, pathPrefix, isGlobal = true, agentModels }) {
  const ctx = { coreRoot, pathPrefix, isGlobal };
  const artifacts = [
    ...eachCommandSource(coreRoot, projectCommand, ctx),
    ...eachCommandSource(coreRoot, projectSkill, ctx),
    ...buildAgentArtifacts({ coreRoot, pathPrefix, isGlobal, agentModels }),
    ...buildHookArtifacts({ coreRoot }),
    buildHooksPackageJsonArtifact(),
    ...buildEngineArtifacts({ coreRoot, pathPrefix, isGlobal }),
    ...buildEngineSourceArtifacts({ coreRoot }),
    ...buildScriptsArtifacts({ coreRoot }),
    // Last so it wins any collision: the install must self-identify as
    // `zcode`, otherwise the bundled engine misresolves its runtime.
    buildRuntimeMarkerArtifact(),
  ];
  // Under the default storage root the shim finds this engine through its own
  // runtime-home list, and staying out keeps a project-local `gsd-core/` ahead
  // of it. Everywhere else the install is invisible to the shim.
  const engineRoot = pathPrefix === SHIM_HOME_PREFIX ? null : engineDirOf(pathPrefix);
  // Last writer wins on any residual path collision so the manifest never
  // records the same file twice; insertion order is preserved.
  const byPath = new Map();
  for (const artifact of artifacts) {
    let out = engineRoot ? pinShimEngineRoot(artifact, engineRoot) : artifact;
    out = pinInstructionFileRuntime(out);
    if (INSTRUCTION_FILE_LABEL_PATHS.has(out.relativePath)) out = { ...out, content: retargetInstructionFile(out.content) };
    byPath.set(out.relativePath, out);
  }
  return [...byPath.values()];
}

module.exports = Object.freeze({
  RUNTIME,
  DIR_NAME,
  RUNTIME_MARKER_RELATIVE_PATH,
  RUNTIME_MARKER_VALUE,
  UNSUPPORTED_HOOKS,
  ZCODE_HOOK_EVENTS,
  loadEngine,
  assertEngineSupportsZcode,
  computePathPrefix,
  engineDirOf,
  bootstrapGsdRun,
  projectCommand,
  projectSkill,
  projectAgent,
  stampAgentModel,
  agentIds,
  buildAgentArtifacts,
  buildEngineArtifacts,
  buildEngineSourceArtifacts,
  readPackageVersion,
  buildVersionArtifact,
  buildRuntimeMarkerArtifact,
  buildScriptsArtifacts,
  discoverPackageScripts,
  discoverHookScripts,
  transformHookScript,
  buildHookArtifacts,
  buildHooksPackageJsonArtifact,
  buildHooksConfig,
  withArgsNonce,
  isUnderHome,
  shouldReuseArgsNonce,
  isExecutableArtifact,
  SHIM_RUNTIME_ROOT_SOURCE,
  SHIM_AT_CALL_SOURCE,
  pinShimEngineRoot,
  NEW_PROJECT_WORKFLOW_PATH,
  pinInstructionFileRuntime,
  retargetInstructionFile,
  INSTRUCTION_FILE_LABEL_PATHS,
  buildProjectionArtifacts,
  relativeRequires,
  resolveRequire,
  isInside,
  extractRelativeRequires,
});
