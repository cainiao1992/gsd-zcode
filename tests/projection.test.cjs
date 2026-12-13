'use strict';

/**
 * Unit tests for src/projection.cjs — the ZCode artifact projection.
 * Run with `npm test` (node --test).
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const eos = require('../src/eos.cjs');
const p = require('../src/projection.cjs');

const CORE = eos.resolveCoreRoot();
const HOMEDIR = os.homedir();
const HOME_PREFIX = '$HOME/.zcode/';

const posix = (dir) => path.resolve(dir).replace(/\\/g, '/');

/** Build the full projection for a root, always minting a fresh nonce. */
const build = (root) => p.withArgsNonce({ coreRoot: CORE, root, reuse: false }, () =>
  p.buildProjectionArtifacts({ coreRoot: CORE, pathPrefix: p.computePathPrefix({ coreRoot: CORE, root }) }));

const byPathOf = (artifacts) => new Map(artifacts.map((a) => [a.relativePath, a.content]));

test('computePathPrefix emits the $HOME form under home and the absolute path otherwise', () => {
  assert.equal(p.computePathPrefix({ coreRoot: CORE, root: path.join(HOMEDIR, '.zcode') }), HOME_PREFIX);
  const outside = path.join(os.tmpdir(), 'gsd-zcode-prefix-x');
  assert.equal(p.computePathPrefix({ coreRoot: CORE, root: outside }), `${posix(outside)}/`);
});

test('projectCommand ships the source frontmatter and points @-refs at the ZCode home', () => {
  const source = [
    '---',
    'name: gsd:plan-phase',
    'description: Create detailed phase plan',
    'argument-hint: "[phase]"',
    'effort: max',
    'allowed-tools:',
    '  - Read',
    '---',
    '',
    '<arguments>$ARGUMENTS</arguments>',
    '@~/.claude/gsd-core/workflows/plan-phase.md',
    '',
    '```bash',
    'PLAN=$(gsd_run state get phase)',
    '```',
  ].join('\n');

  const art = p.projectCommand('plan-phase', source, {
    coreRoot: CORE, pathPrefix: HOME_PREFIX, isGlobal: true, engine: p.loadEngine(CORE),
  });

  assert.equal(art.relativePath, 'commands/gsd-plan-phase.md');
  // Upstream's zcode layout declares `converter: null` for commands: frontmatter is the source's own.
  assert.match(art.content, /^---\nname: gsd:plan-phase\ndescription: Create detailed phase plan\n/);
  assert.match(art.content, /<arguments>\$ARGUMENTS<\/arguments>/);
  // #4002: the @-ref lands on the ZCode home in the tilde form ZCode expands.
  assert.match(art.content, /@~\/\.zcode\/gsd-core\/workflows\/plan-phase\.md/);
  assert.doesNotMatch(art.content, /\.claude\/gsd-core/);
  assert.equal(p.bootstrapGsdRun(art.content, '$HOME/.zcode'), art.content, 'the later block is bootstrapped');
});

test('projectSkill derives a named skill from a command source', () => {
  const source = '---\nname: gsd:help\ndescription: Help\nargument-hint: "[x]"\n---\n\n<arguments>$ARGUMENTS</arguments>\n@~/.claude/gsd-core/workflows/help.md\n';

  const art = p.projectSkill('help', source, {
    coreRoot: CORE, pathPrefix: HOME_PREFIX, isGlobal: true, engine: p.loadEngine(CORE),
  });

  assert.equal(art.relativePath, 'skills/gsd-help/SKILL.md');
  assert.match(art.content, /^---\nname: gsd-help\ndescription:/);
  assert.match(art.content, /@~\/\.zcode\/gsd-core\/workflows\/help\.md/);
  assert.doesNotMatch(art.content, /\.claude\/gsd-core/);
});

test('projectAgent keeps the tool grant list minus mcp__*, which ZCode treats as required servers', () => {
  const art = p.projectAgent('gsd-executor.md', [
    '---',
    'name: gsd-executor',
    'description: Executes GSD plans',
    "tools: Read, Write, Bash, mcp__context7__*, mcp__plugin_context7_context7__*",
    'color: yellow',
    '---',
    '',
    'Read `.claude/gsd-core/local.md` and @~/.claude/gsd-core/references/mandatory-initial-read.md',
    '',
    '```bash',
    'INIT=$(gsd_run query init.execute-phase)',
    '```',
  ].join('\n'), {
    coreRoot: CORE, pathPrefix: HOME_PREFIX, isGlobal: true, engine: p.loadEngine(CORE),
  });

  assert.equal(art.relativePath, 'agents/gsd-executor.md');
  assert.match(art.content, /^---\nname: gsd-executor\ndescription: Executes GSD plans\ntools: Read, Write, Bash\ncolor: yellow\n---/);
  assert.doesNotMatch(art.content, /mcp__/);
  // The home-anchored reference follows the install; the bare project-local
  // `.claude/` spelling is the engine's own project-local fallback and stays.
  assert.match(art.content, /@\$HOME\/\.zcode\/gsd-core\/references\/mandatory-initial-read\.md/);
  assert.match(art.content, /`\.claude\/gsd-core\/local\.md`/);
  assert.equal(p.bootstrapGsdRun(art.content, '$HOME/.zcode'), art.content);
});

const PROVIDER = 'account:bigmodel-individual-coding-plan';
const FLASH_MAX = { model: `${PROVIDER}/GLM-5.3-Flash`, thoughtLevel: 'max' };

test('stampAgentModel pins a model and reasoning level in the frontmatter', () => {
  const source = '---\nname: gsd-executor\ndescription: Executes GSD plans\ncolor: yellow\n# hooks:\n#   PostToolUse: []\n---\n\n<role>\n';

  const stamped = p.stampAgentModel(source, FLASH_MAX);

  // ZCode refuses a definition that names a model without a reasoning level.
  assert.equal(stamped, '---\nname: gsd-executor\ndescription: Executes GSD plans\ncolor: yellow\n# hooks:\n#   PostToolUse: []\n'
    + 'model: account:bigmodel-individual-coding-plan/GLM-5.3-Flash\nthoughtLevel: max\n---\n\n<role>\n');
});

test('stampAgentModel replaces the model lines it finds and keeps each line ending', () => {
  assert.equal(
    p.stampAgentModel('---\nname: gsd-x\nmodel: opus\nthoughtLevel: low\ndescription: X\n---\nbody', { model: 'p/m', thoughtLevel: 'high' }),
    '---\nname: gsd-x\nmodel: p/m\nthoughtLevel: high\ndescription: X\n---\nbody',
  );
  assert.equal(
    p.stampAgentModel('---\r\nname: gsd-x\r\n---\r\nbody', { model: 'p/m', thoughtLevel: 'high' }),
    '---\r\nname: gsd-x\r\nmodel: p/m\r\nthoughtLevel: high\r\n---\r\nbody',
  );
});

test('stampAgentModel changes nothing without a selection or a frontmatter block', () => {
  const source = '---\nname: gsd-x\n---\n\nA rule in the body:\n\n---\n';

  assert.equal(p.stampAgentModel(source, undefined), source);
  assert.equal(p.stampAgentModel(source, null), source);
  assert.equal(p.stampAgentModel('no frontmatter\n---\n', FLASH_MAX), 'no frontmatter\n---\n');
});

test('projectAgent pins only the agents the plan names', () => {
  const source = '---\nname: gsd-executor\ndescription: Executes GSD plans\ntools: Read\n---\n\n```bash\nINIT=$(gsd_run query init.execute-phase)\n```';
  const ctx = { coreRoot: CORE, pathPrefix: HOME_PREFIX, isGlobal: true, engine: p.loadEngine(CORE) };

  const pinned = p.projectAgent('gsd-executor.md', source, { ...ctx, agentModels: { 'gsd-executor': FLASH_MAX } });

  assert.equal(pinned.content, p.stampAgentModel(p.projectAgent('gsd-executor.md', source, ctx).content, FLASH_MAX));
  assert.equal(
    p.projectAgent('gsd-verifier.md', source, { ...ctx, agentModels: { 'gsd-executor': FLASH_MAX } }).content,
    p.projectAgent('gsd-verifier.md', source, ctx).content,
  );
});

test('buildAgentArtifacts carries the plan to every agent it names', () => {
  const plan = {
    'gsd-planner': { model: `${PROVIDER}/GLM-5.4`, thoughtLevel: 'max' },
    'gsd-plan-checker': { model: `${PROVIDER}/GLM-5.3-Flash`, thoughtLevel: 'low' },
  };

  const agents = byPathOf(p.buildAgentArtifacts({ coreRoot: CORE, pathPrefix: HOME_PREFIX, agentModels: plan }));

  assert.match(agents.get('agents/gsd-planner.md'), /\nmodel: account:bigmodel-individual-coding-plan\/GLM-5\.4\nthoughtLevel: max\n---/);
  assert.match(agents.get('agents/gsd-plan-checker.md'), /\nmodel: [^\n]*GLM-5\.3-Flash\nthoughtLevel: low\n---/);
  assert.doesNotMatch(agents.get('agents/gsd-executor.md'), /\nmodel:|\nthoughtLevel:/);
});

test('the new-project workflow resolves the instruction file as zcode', () => {
  const byPath = byPathOf(build(path.join(HOMEDIR, '.zcode')));
  const workflow = byPath.get('gsd-core/workflows/new-project.md');

  // gsd-core derives the runtime from hard-coded branches that have no zcode
  // case, so /gsd-new-project would write .claude/CLAUDE.md — a file ZCode
  // never loads.
  assert.ok(workflow.includes('INSTRUCTION_FILE=$(gsd_run query project-instruction-file --runtime zcode)'));
  assert.ok(!workflow.includes('--runtime "$RUNTIME"'));
  // The runtime enumeration now names ZCode, so a model reading the list does
  // not conclude the project is Claude-shaped.
  assert.ok(workflow.includes('`AGENTS.md` for codex/opencode/kilo/kimi/zcode'));
  assert.doesNotMatch(workflow, /`AGENTS\.md` for codex\/opencode\/kilo\/kimi(?!\/zcode)/);
  for (const [rel, content] of byPath) {
    if (rel !== 'gsd-core/workflows/new-project.md') assert.ok(!content.includes('project-instruction-file --runtime zcode'), rel);
  }
});

test('shipped hook messages name the flat /gsd- commands ZCode registers', () => {
  const artifacts = byPathOf(p.buildHookArtifacts({ coreRoot: CORE }));
  const guard = artifacts.get('hooks/gsd-workflow-guard.js');
  assert.match(guard, /\/gsd-fast/);
  assert.match(guard, /\/gsd-quick/);
  assert.doesNotMatch(guard, /\/gsd:/);
});

test('agents name the instruction file ZCode loads', () => {
  const agents = byPathOf(p.buildAgentArtifacts({ coreRoot: CORE, pathPrefix: HOME_PREFIX }));

  const naming = [...agents].filter(([, content]) => content.includes('AGENTS.md'));
  assert.ok(naming.length >= 13, `agents naming the instruction file: ${naming.length}`);
  for (const [rel, content] of agents) assert.doesNotMatch(content, /CLAUDE\.md/, rel);
  // The checks that are conditional on the file now follow it.
  assert.match(agents.get('agents/gsd-plan-checker.md'), /If no `\.\/AGENTS\.md` exists in the working directory/);
  assert.match(agents.get('agents/gsd-phase-researcher.md'), /Project Constraints \(from AGENTS\.md\)/);
  // The engine's own source copies ship verbatim; the workflows' read-side
  // mentions stay too: the primary session has AGENTS.md injected already.
  const byPath = byPathOf(build(path.join(HOMEDIR, '.zcode')));
  assert.match(byPath.get('gsd-core/agents/gsd-plan-checker.md'), /`\.\/CLAUDE\.md`/);
  assert.match(byPath.get('gsd-core/workflows/plan-phase.md'), /Read \.\/CLAUDE\.md or \.\/\.zcode\/CLAUDE\.md if either exists/);
});

test('the profile-user command, skill and workflow name the file they write', () => {
  const byPath = byPathOf(build(path.join(HOMEDIR, '.zcode')));

  for (const rel of ['commands/gsd-profile-user.md', 'skills/gsd-profile-user/SKILL.md', 'gsd-core/workflows/profile-user.md']) {
    assert.doesNotMatch(byPath.get(rel), /CLAUDE\.md/, rel);
  }
  const workflow = byPath.get('gsd-core/workflows/profile-user.md');
  assert.ok(workflow.includes('"Global AGENTS.md" -- "Add profile to $HOME/.zcode/AGENTS.md for all projects"'));
  assert.ok(workflow.includes('<resolved claude_md_path, default AGENTS.md>'), 'the project target is the root AGENTS.md');
  // The JSON key the engine returns keeps its name.
  assert.match(workflow, /`claude_md_path` actually returned/);
});

test('the instruction-file rewrites are idempotent and scoped to their artifacts', () => {
  const workflow = { relativePath: 'gsd-core/workflows/new-project.md', content: 'a project-instruction-file --runtime "$RUNTIME" b' };

  const pinned = p.pinInstructionFileRuntime(workflow);

  assert.equal(pinned.content, 'a project-instruction-file --runtime zcode b');
  assert.equal(p.pinInstructionFileRuntime(pinned).content, pinned.content);
  // Another file, or one gsd-core has reworded, is left as it is.
  const other = { ...workflow, relativePath: 'gsd-core/workflows/other.md' };
  assert.equal(p.pinInstructionFileRuntime(other), other);
  assert.equal(p.pinInstructionFileRuntime({ ...workflow, content: 'reworded upstream' }).content, 'reworded upstream');
  assert.equal(
    p.retargetInstructionFile('see ./CLAUDE.md, ./.zcode/CLAUDE.md and $HOME/.zcode/CLAUDE.md'),
    'see ./AGENTS.md, AGENTS.md and $HOME/.zcode/AGENTS.md',
  );
  const retargeted = p.retargetInstructionFile('Dimension 10: AGENTS.md compliance');
  assert.equal(p.retargetInstructionFile(retargeted), retargeted);
});

test('buildProjectionArtifacts produces the full ZCode surface', () => {
  const artifacts = build(path.join(HOMEDIR, '.zcode'));
  const byPath = byPathOf(artifacts);
  const count = (prefix) => artifacts.filter((a) => a.relativePath.startsWith(prefix)).length;

  // One command and one skill per command source, one agent per roster entry —
  // counted from the sources so an upstream add/remove needs no edit here.
  const commandSources = fs.readdirSync(path.join(CORE, 'commands', 'gsd'))
    .filter((name) => name.endsWith('.md') && !name.endsWith('.compact.md')).length;
  assert.equal(count('commands/'), commandSources);
  assert.equal(count('skills/'), commandSources);
  // Every `gsd-*.md` agent except the `.compact.md` variants ships: ZCode
  // registers a subagent by frontmatter name and drops the bare name when two
  // definitions share it. Counted from the source, independent of the helper.
  const agentSources = fs.readdirSync(path.join(CORE, 'agents'))
    .filter((name) => name.startsWith('gsd-') && name.endsWith('.md') && !name.endsWith('.compact.md')).length;
  assert.equal(count('agents/'), agentSources);
  assert.equal(artifacts.filter((a) => a.relativePath.startsWith('agents/') && a.relativePath.endsWith('.compact.md')).length, 0);
  assert.ok(count('gsd-core/') > 800, `engine files: ${count('gsd-core/')}`);

  assert.ok(byPath.has('gsd-core/bin/gsd-tools.cjs'));
  assert.ok(byPath.has('gsd-core/bin/gsd_run'));
  assert.ok(byPath.has('gsd-core/workflows/plan-phase.md'));
  // The engine reads its own command and agent sources at runtime; they ship verbatim.
  assert.equal(byPath.get('gsd-core/commands/gsd/plan-phase.md'),
    fs.readFileSync(path.join(CORE, 'commands', 'gsd', 'plan-phase.md'), 'utf8'));
  assert.equal(byPath.get('gsd-core/agents/gsd-code-reviewer.compact.md'),
    fs.readFileSync(path.join(CORE, 'agents', 'gsd-code-reviewer.compact.md'), 'utf8'));
  assert.equal(byPath.get('gsd-core/.gsd-runtime'), 'zcode\n');
  assert.equal(byPath.get('gsd-core/VERSION'), require('../node_modules/@opengsd/gsd-core/package.json').version);
  assert.equal(byPath.get('hooks/package.json'), '{"type":"commonjs"}\n');
  assert.ok(byPath.has('hooks/gsd-prompt-guard.js'));
  assert.ok(byPath.has('scripts/fix-slash-commands.cjs'), 'command-roster requires this at load');
  assert.ok(byPath.has('scripts/changeset/cli.cjs'), 'workflows/update.md invokes this');
});

test('engine markdown is transformed the way the official installer does it', () => {
  const root = path.join(os.tmpdir(), 'gsd-zcode-engine');
  const byPath = byPathOf(build(root));
  const planPhase = byPath.get('gsd-core/workflows/plan-phase.md');

  assert.ok(planPhase.includes(`@${posix(root)}/gsd-core/references/`), '@-include rewritten');
  assert.ok(!/~\/\.claude\/gsd-core/.test(planPhase), 'no ~/.claude engine refs');
  assert.ok(/<<'GSD_ARGS_END_[0-9a-f]{32}'/.test(planPhase), 'nonce stamped');
  const executePhase = byPath.get('gsd-core/workflows/execute-phase.md');
  assert.match(executePhase, /config-get runtime --default zcode/);
  assert.match(executePhase, /config-get workflow\.use_worktrees --default false/);

  // The engine knows the zcode runtime: its code must not be rewritten.
  const sourceEntry = fs.readFileSync(path.join(CORE, 'gsd-core', 'bin', 'gsd-tools.cjs'), 'utf8');
  assert.equal(byPath.get('gsd-core/bin/gsd-tools.cjs'), sourceEntry);

  // The shim still resolves the engine in the first block of every workflow …
  assert.ok(planPhase.includes('_GSD_SHIM_NAME="gsd-tools.cjs"'));
  // … and under a home root every later block points at `$HOME/.zcode`.
  const home = byPathOf(build(path.join(HOMEDIR, '.zcode')));
  assert.match(home.get('gsd-core/workflows/plan-phase.md'),
    /^GSD_TOOLS="\$HOME\/\.zcode\/gsd-core\/bin\/gsd-tools\.cjs"; gsd_run\(\) \{ node "\$GSD_TOOLS" "\$@"; \}$/m);
});

/** The engine shim's first candidate and first resolution branch, as gsd-core ships them. */
const SHIM_RUNTIME_ROOT_LINE = '_GSD_RUNTIME_ROOT="${RUNTIME_DIR:-$(git rev-parse --show-toplevel 2>/dev/null || pwd)}"';
const SHIM_PROJECT_ENGINE = '"${_GSD_RUNTIME_ROOT}/gsd-core/bin/${_GSD_SHIM_NAME}"';
const SHIM_FIRST_PROBE = `if _gsd_at ${SHIM_PROJECT_ENGINE}`;
const SHIM_PINNED_PROBE = `if _gsd_at "\${_GSD_ENGINE_ROOT}/gsd-core/bin/\${_GSD_SHIM_NAME}" ${SHIM_PROJECT_ENGINE}`;

test('a root the shim cannot reach gets its engine pinned into every shim', () => {
  const root = path.join(os.tmpdir(), 'gsd-zcode-pin');
  const engine = posix(root);
  const pinned = byPathOf(build(root));
  const planPhase = pinned.get('gsd-core/workflows/plan-phase.md');

  assert.ok(planPhase.includes(`${SHIM_RUNTIME_ROOT_LINE}; _GSD_ENGINE_ROOT="${engine}"`));
  assert.equal(planPhase.split(SHIM_PINNED_PROBE).length - 1, 1, 'the first branch probes this install, then the project root');
  // `_GSD_RUNTIME_ROOT` stays the project root: workflows pass it as `--cwd`.
  assert.ok(!planPhase.includes(`_GSD_RUNTIME_ROOT="${engine}"`));
  // The engine re-emits this snippet wherever it regenerates a launcher.
  assert.ok(pinned.get('gsd-core/workflows/_runtime-launcher.snippet.sh').includes(`_GSD_ENGINE_ROOT="${engine}"`));

  const plain = byPathOf(build(path.join(HOMEDIR, '.zcode')));
  for (const [rel, content] of plain) {
    const expected = content.split(SHIM_FIRST_PROBE).length - 1;
    assert.equal(pinned.get(rel).split(SHIM_FIRST_PROBE).length - 1, 0, `${rel}: an unpatched shim remains`);
    assert.equal(pinned.get(rel).split(`_GSD_ENGINE_ROOT="${engine}"`).length - 1, expected, `${rel}: patch count`);
  }
});

test('the default storage root keeps the shim exactly as the official installer ships it', () => {
  // The shim's own runtime-home list already probes `$HOME/.zcode`, so leaving
  // it alone there keeps a project-local `gsd-core/` ahead of this install.
  for (const [, content] of byPathOf(build(path.join(HOMEDIR, '.zcode')))) {
    assert.ok(!content.includes('_GSD_ENGINE_ROOT'));
  }
});

test('engine code is verbatim whatever the root', () => {
  // Markdown under gsd-core/ goes through the official installer's transform
  // chain; code does not, and a patch meant for the shim must never reach it.
  const binDir = path.join(CORE, 'gsd-core', 'bin');
  const walk = (dir) => fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return walk(full);
    return entry.name.endsWith('.md') ? [] : [path.relative(CORE, full).split(path.sep).join('/')];
  });
  const sources = walk(binDir);

  for (const root of [path.join(HOMEDIR, '.zcode'), path.join(os.tmpdir(), 'gsd-zcode-verbatim')]) {
    const byPath = byPathOf(build(root));
    for (const rel of sources) {
      assert.equal(byPath.get(rel), fs.readFileSync(path.join(CORE, rel), 'utf8'), `${root}: ${rel}`);
    }
  }
});

test('no fenced shell block calls gsd_run without defining it', () => {
  const artifacts = build(path.join(HOMEDIR, '.zcode'));
  // The engine's own command and agent sources are verbatim copies it re-emits
  // from; everything else is content the model may be handed to run.
  const markdown = artifacts.filter((a) => a.relativePath.endsWith('.md')
    && !a.relativePath.startsWith('gsd-core/commands/') && !a.relativePath.startsWith('gsd-core/agents/'));
  const bootstrapped = markdown.filter((a) => a.content.includes('gsd_run() { node "$GSD_TOOLS" "$@"; }'));

  assert.ok(bootstrapped.length > 100, `files carrying a bootstrap: ${bootstrapped.length}`);
  // Idempotence is the proof: a second pass finds nothing left to bootstrap.
  for (const art of markdown) {
    assert.equal(p.bootstrapGsdRun(art.content, '$HOME/.zcode'), art.content, art.relativePath);
  }
});

/** Flatten a hooks config into one entry per hook, tagged with its event and matcher. */
const hookEntries = (hooks) => Object.entries(hooks).flatMap(([event, groups]) =>
  groups.flatMap((g) => g.hooks.map((h) => ({ event, matcher: g.matcher, ...h }))));

test('buildHooksConfig registers engine hook rows as process hooks ZCode runs without a shell', () => {
  const hookRoot = '/opt/gsd-zcode-hooks';
  const { hooks, unregistered } = p.buildHooksConfig({
    coreRoot: CORE, hookRoot, platform: 'linux', env: {}, execPath: '/usr/local/bin/node',
  });

  // Every registered event is one ZCode fires; the engine table may add events
  // (e.g. the 1.25.0 Stop pause hook), but the core three must always be present.
  const events = Object.keys(hooks);
  assert.ok(events.every((event) => p.ZCODE_HOOK_EVENTS.includes(event)), `unexpected events: ${events}`);
  for (const core of ['SessionStart', 'PreToolUse', 'PostToolUse']) {
    assert.ok(events.includes(core), `core event ${core} missing`);
  }
  assert.deepEqual(unregistered, []);
  const entries = hookEntries(hooks);
  assert.ok(entries.length > 10, `registered hooks: ${entries.length}`);

  for (const hook of entries) {
    // A `command` hook is handed to the system shell, where the engine's
    // POSIX node-resolving wrapper does not parse on Windows; `process` is argv.
    assert.equal(hook.type, 'process');
    assert.equal(hook.args.length, 1);
    assert.match(hook.args[0], new RegExp(`^${hookRoot}/hooks/[A-Za-z0-9._-]+$`), 'a real path: process hooks expand nothing');
    // The engine rows carry seconds; a row without a timeout gets no bound.
    if (hook.timeoutMs !== undefined) assert.equal(hook.timeoutMs % 1000, 0);
  }

  const byFile = (file) => entries.find((h) => h.args[0].endsWith(`/hooks/${file}`));
  // JS hooks run on the resolved node: a GUI-launched host need not have node on PATH.
  assert.equal(byFile('gsd-prompt-guard.js').command, '/usr/local/bin/node');
  assert.equal(byFile('gsd-validate-commit.sh').command, 'bash');
  assert.equal(byFile('gsd-prompt-guard.js').matcher, 'Write|Edit');
  assert.equal(byFile('gsd-agent-isolation-guard.js').matcher, 'Agent|Task');
  // Blocking guards carry the engine's blocking timeout.
  assert.equal(byFile('gsd-prompt-guard.js').timeoutMs, 120_000);
  // ZCode has no statusline, so the bridge file gsd-context-monitor.js reads is never written.
  assert.ok(!byFile('gsd-context-monitor.js'));
  // Product decision: GSD's npm self-update is not shipped.
  assert.ok(!byFile('gsd-check-update.js'));
});

test('shell hooks are reported, not silently dropped, when no bash can be resolved', () => {
  const withoutBash = p.buildHooksConfig({
    coreRoot: CORE, hookRoot: '/r', platform: 'win32', env: {}, execPath: 'C:\\node\\node.exe',
  });

  assert.ok(hookEntries(withoutBash.hooks).length > 5, 'JS hooks do not depend on bash');
  assert.equal(hookEntries(withoutBash.hooks).some((h) => h.args[0].endsWith('.sh')), false);
  assert.ok(withoutBash.unregistered.length > 0);
  for (const item of withoutBash.unregistered) {
    assert.match(item.file, /\.sh$/);
    assert.match(item.reason, /bash/i);
  }
  assert.equal(hookEntries(withoutBash.hooks)[0].command, 'C:/node/node.exe');

  // ZCode exports its own Git Bash for Claude-compatible tools; the engine only
  // reads GSD_BASH_PATH, so the installer bridges one to the other.
  const exists = process.execPath; // any existing file stands in for a discovered bash
  const bridged = p.buildHooksConfig({
    coreRoot: CORE, hookRoot: '/r', platform: 'win32', env: { CLAUDE_CODE_GIT_BASH_PATH: exists }, execPath: exists,
  });
  assert.ok(hookEntries(bridged.hooks).some((h) => h.args[0].endsWith('.sh') && h.command === posix(exists)));
  assert.deepEqual(bridged.unregistered, []);
});

test('every registered hook resolves to a file the projection ships', () => {
  const root = path.join(os.tmpdir(), 'gsd-zcode-dangling');
  const produced = new Set(build(root).map((a) => a.relativePath));
  const { hooks } = p.buildHooksConfig({
    coreRoot: CORE, hookRoot: posix(root), platform: 'linux', env: {}, execPath: process.execPath,
  });

  for (const hook of hookEntries(hooks)) {
    const match = /hooks\/([A-Za-z0-9._-]+\.(?:c?js|mjs|sh))$/.exec(hook.args[0]);
    assert.ok(match, `unparsable hook argument: ${hook.args[0]}`);
    assert.ok(produced.has(`hooks/${match[1]}`), `dangling: ${hook.args[0]}`);
  }
});

test('discoverHookScripts ships the closure and reports every skip', () => {
  const { scripts, skipped } = p.discoverHookScripts({ coreRoot: CORE });

  assert.ok(scripts.includes('gsd-prompt-guard.js'));
  assert.ok(scripts.includes('lib/isolation-sentinel.js'), 'engine-required hook helper travels');
  assert.ok(!scripts.includes('gsd-check-update.js'));
  assert.ok(!scripts.includes('gsd-context-monitor.js'));
  assert.ok(skipped.some((s) => s.file === 'gsd-check-update.js' && /self-update/.test(s.reason)));
  assert.ok(skipped.some((s) => s.file === 'gsd-context-monitor.js' && /statusline/.test(s.reason)));
});

test('shouldReuseArgsNonce is true only for roots under $HOME', () => {
  assert.equal(p.shouldReuseArgsNonce(path.join(HOMEDIR, '.zcode')), true);
  assert.equal(p.shouldReuseArgsNonce(path.join(os.tmpdir(), 'gsd-zcode-nonce')), false);
});
