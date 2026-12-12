'use strict';

/**
 * gsd-zcode — plugin artifact builder.
 *
 * Produces a self-contained ZCode plugin directory (`.zcode-plugin/plugin.json`,
 * commands/, skills/, agents/, hooks/, gsd-core/, scripts/) plus a one-plugin
 * local marketplace manifest, so `zcode plugins marketplace add <dir>` and
 * `zcode plugins install gsd-zcode@gsd-zcode-local` materialize it into ZCode's
 * versioned plugin cache.
 *
 * Everything else is projection.cjs: the only differences from a traditional
 * install are where the content points and the two manifest files.
 */
const path = require('node:path');

const pkg = require('../package.json');
const projection = require('./projection.cjs');

/** Plugin id (also the directory name under a marketplace). */
const PLUGIN_NAME = 'gsd-zcode';
/** Local marketplace id; kept distinct so it never collides with a remote one. */
const MARKETPLACE_NAME = 'gsd-zcode-local';
/** Plugin source path, relative to the marketplace root. */
const PLUGIN_SOURCE_SUBDIR = `plugins/${PLUGIN_NAME}`;
const MANIFEST_RELATIVE_PATH = '.zcode-plugin/plugin.json';
const MARKETPLACE_RELATIVE_PATH = 'marketplace.json';
const HOOKS_CONFIG_RELATIVE_PATH = 'hooks/hooks.json';
/**
 * The one place ZCode expands a plugin's root: hook argv (and MCP config).
 * Skill, command and agent content is never substituted, which is why every
 * other path in the tree is baked to the cache instead. ZCode's own name for
 * it — the hooks docs list `${CLAUDE_PLUGIN_ROOT}` as the compatible alias.
 */
const PLUGIN_ROOT_VARIABLE = '${ZCODE_PLUGIN_ROOT}';
const PLUGIN_DESCRIPTION = 'GSD spec-driven development system for ZCode — commands, agents, skills, and hooks.';
/**
 * Declared explicitly rather than left to auto-discovery: a component ZCode
 * fails to find is skipped silently. `hooks` stays out — `hooks/hooks.json` is
 * discovered on its own.
 */
const COMPONENT_DIRECTORIES = Object.freeze({ commands: './commands', skills: './skills', agents: './agents' });
const REPO_URL = pkg.repository.url.replace(/^git\+/, '').replace(/\.git$/, '');

// ── Host rules the tree is checked against ───────────────────────────────────
// All three are read off the installed ZCode build; each is a case where the
// host drops or refuses a component without failing the install.
const PLUGIN_NAME_RE = /^[a-z0-9][a-z0-9._-]{0,127}$/;
const COMMAND_NAME_RE = /^[a-z0-9][a-z0-9_:-]{0,63}$/;
const MAX_DESCRIPTION_LENGTH = 1024;

/**
 * Where ZCode materializes the plugin: it copies the marketplace source into
 * `<root>/cli/plugins/marketplaces/<name>/` and installs from that snapshot
 * into this versioned cache, and runs THAT copy — so it is the only stable
 * root the projected content can point at.
 */
function pluginCacheRoot(root, version) {
  return path.join(root, 'cli', 'plugins', 'cache', MARKETPLACE_NAME, PLUGIN_NAME, version)
    .split(path.sep).join('/');
}

/** `.zcode-plugin/plugin.json` — the ZCode-native manifest. */
function buildPluginJson({ version }) {
  const manifest = {
    name: PLUGIN_NAME,
    version,
    description: PLUGIN_DESCRIPTION,
    author: { name: pkg.author },
    homepage: REPO_URL,
    repository: REPO_URL,
    license: pkg.license,
    keywords: pkg.keywords,
    ...COMPONENT_DIRECTORIES,
  };
  return { relativePath: MANIFEST_RELATIVE_PATH, content: `${JSON.stringify(manifest, null, 2)}\n` };
}

/**
 * `marketplace.json` — a single-plugin local marketplace at the stage root.
 *
 * A relative string `source` is resolved against the marketplace root; the
 * plugin id ZCode registers is `<plugin>@<marketplace>`.
 */
function buildMarketplaceJson({ version }) {
  const manifest = {
    name: MARKETPLACE_NAME,
    description: `Local marketplace hosting the ${PLUGIN_NAME} plugin.`,
    owner: { name: pkg.author },
    plugins: [
      {
        name: PLUGIN_NAME,
        source: `./${PLUGIN_SOURCE_SUBDIR}`,
        description: PLUGIN_DESCRIPTION,
        version,
      },
    ],
  };
  return { relativePath: MARKETPLACE_RELATIVE_PATH, content: `${JSON.stringify(manifest, null, 2)}\n` };
}

/**
 * `hooks/hooks.json` — the same hook rows a traditional install registers, as
 * process hooks whose script base is the plugin root variable.
 */
function buildPluginHooksJson({ coreRoot }) {
  const { hooks } = projection.buildHooksConfig({ coreRoot, hookRoot: PLUGIN_ROOT_VARIABLE });
  return { relativePath: HOOKS_CONFIG_RELATIVE_PATH, content: `${JSON.stringify({ hooks }, null, 2)}\n` };
}

/**
 * Build the complete artifact list for the plugin directory itself.
 *
 * Every content path is baked to `pluginCacheRoot(root, version)`: this host
 * substitutes the plugin root in hook argv only.
 *
 * @param {{ coreRoot: string, root: string, version: string, agentModels?: object }} opts
 *   `root` is the ZCode storage root the plugin is installed under;
 *   `agentModels` is a model plan (src/models.cjs), absent when nothing is pinned.
 * @returns {Array<{ relativePath: string, content: string }>}
 */
function buildPluginArtifacts({ coreRoot, root, version, agentModels }) {
  const cacheRoot = pluginCacheRoot(root, version);
  const pathPrefix = projection.computePathPrefix({ coreRoot, root: cacheRoot });
  const artifacts = projection.withArgsNonce(
    { coreRoot, root: cacheRoot, reuse: projection.shouldReuseArgsNonce(cacheRoot) },
    () => [
      ...projection.buildProjectionArtifacts({ coreRoot, pathPrefix, agentModels }),
      buildPluginHooksJson({ coreRoot }),
      buildPluginJson({ version }),
    ],
  );
  const byPath = new Map();
  for (const artifact of artifacts) byPath.set(artifact.relativePath, artifact);
  return [...byPath.values()];
}

/**
 * Build the marketplace-rooted artifact list: marketplace.json plus the plugin
 * tree under `plugins/gsd-zcode/`.
 * @returns {Array<{ relativePath: string, content: string }>}
 */
function buildMarketplaceArtifacts(opts) {
  return [
    buildMarketplaceJson({ version: opts.version }),
    ...buildPluginArtifacts(opts).map((artifact) => ({
      relativePath: path.posix.join(PLUGIN_SOURCE_SUBDIR, artifact.relativePath),
      content: artifact.content,
    })),
  ];
}

// ── Local validation ─────────────────────────────────────────────────────────

/** The frontmatter lines of a Markdown file: [] when there is no closed block. */
function frontmatterLines(content) {
  const lines = content.split(/\r?\n/);
  if (lines[0]?.trim() !== '---') return [];
  const end = lines.findIndex((line, index) => index > 0 && line.trim() === '---');
  return end < 0 ? [] : lines.slice(1, end);
}

/** A frontmatter key's inline value, unquoted: '' when absent or a block. */
function inlineValue(frontmatter, key) {
  const line = frontmatter.find((candidate) => new RegExp(`^${key}\\s*:`).test(candidate));
  return line === undefined ? '' : line.slice(line.indexOf(':') + 1).trim().replace(/^["']|["']$/g, '');
}

/**
 * Check a staged marketplace tree against the rules ZCode applies silently.
 *
 * `zcode plugins validate` is the authority, but it needs the CLI — and it
 * reports only what makes an install fail, not what makes ZCode skip a
 * component at load time. This covers both, so a staged tree is never handed
 * over with a hole in it.
 *
 * @param {Array<{ relativePath: string, content: string }>} artifacts
 *   marketplace-rooted, as `buildMarketplaceArtifacts` returns them
 * @returns {string[]} one line per problem; empty when the tree is sound
 */
function findPluginTreeProblems(artifacts) {
  const byPath = new Map(artifacts.map((artifact) => [artifact.relativePath, artifact.content]));
  const pluginPath = (relative) => `${PLUGIN_SOURCE_SUBDIR}/${relative}`;
  const problems = [];

  let manifest;
  try {
    manifest = JSON.parse(byPath.get(pluginPath(MANIFEST_RELATIVE_PATH)));
  } catch {
    manifest = null;
  }
  if (!manifest || typeof manifest !== 'object') {
    return [`${MANIFEST_RELATIVE_PATH}: missing or not valid JSON`];
  }
  if (typeof manifest.name !== 'string' || !PLUGIN_NAME_RE.test(manifest.name)) {
    problems.push(`${MANIFEST_RELATIVE_PATH}: name "${manifest.name}" is not a valid plugin name`);
  }
  if (typeof manifest.version !== 'string' || manifest.version.trim() === '') {
    problems.push(`${MANIFEST_RELATIVE_PATH}: version is missing`);
  }
  for (const [component, directory] of Object.entries(COMPONENT_DIRECTORIES)) {
    const declared = manifest[component];
    const files = typeof declared === 'string'
      ? artifacts.filter((a) => a.relativePath.startsWith(pluginPath(`${declared.replace(/^\.\//, '')}/`)))
      : [];
    if (files.length === 0) {
      problems.push(`${MANIFEST_RELATIVE_PATH}: ${component} "${declared}" holds no files`);
      continue;
    }
    for (const artifact of files) checkMarkdown(artifact, component, problems);
  }

  checkHooks(byPath.get(pluginPath(HOOKS_CONFIG_RELATIVE_PATH)), byPath, pluginPath, problems);
  return problems;
}

/** Report the Markdown files ZCode would drop: bad names, missing frontmatter. */
function checkMarkdown(artifact, component, problems) {
  const relative = artifact.relativePath.slice(PLUGIN_SOURCE_SUBDIR.length + 1);
  const frontmatter = frontmatterLines(artifact.content);
  const description = inlineValue(frontmatter, 'description');
  const missing = (field) => problems.push(`${relative}: ${field} is missing`);

  if (component === 'commands') {
    const stem = relative.slice('commands/'.length, -'.md'.length).replace('/', ':');
    if (!COMMAND_NAME_RE.test(stem)) problems.push(`${relative}: "${stem}" is not a valid command name`);
    if (description === '') missing('description');
  } else if (component === 'skills') {
    if (inlineValue(frontmatter, 'name') === '') missing('name');
    if (description === '') missing('description');
    else if (description.length > MAX_DESCRIPTION_LENGTH) {
      problems.push(`${relative}: description is ${description.length} characters, over ZCode's ${MAX_DESCRIPTION_LENGTH}`);
    }
  } else {
    if (inlineValue(frontmatter, 'name') === '') missing('name');
    if (description === '') missing('description');
    checkAgentModel(frontmatter, relative, problems);
  }
}

/** `model` values ZCode reads as "no selection": the subagent inherits the session model. */
const INHERIT_MODELS = new Set(['inherit', 'main', 'sonnet', 'opus', 'haiku']);

/**
 * Report a pinned model ZCode would refuse when the subagent is dispatched: a
 * value that is not `providerId/modelId`, or one that names a model without a
 * reasoning level (`thoughtLevel`, or a `$level` suffix on the model).
 */
function checkAgentModel(frontmatter, relative, problems) {
  const model = inlineValue(frontmatter, 'model');
  if (model === '' || INHERIT_MODELS.has(model)) return;
  const [selection, level] = model.split('$');
  if (!/^[^/\s]+\/[^/\s]+$/.test(selection)) {
    problems.push(`${relative}: model "${model}" is not providerId/modelId`);
  } else if (level === undefined && inlineValue(frontmatter, 'thoughtLevel') === '') {
    problems.push(`${relative}: model "${model}" has no thoughtLevel`);
  }
}

/** Report hook config ZCode would ignore: unknown events, scripts not in the tree. */
function checkHooks(rawHooks, byPath, pluginPath, problems) {
  let config;
  try {
    config = JSON.parse(rawHooks).hooks;
  } catch {
    config = null;
  }
  if (!config || typeof config !== 'object') {
    problems.push(`${HOOKS_CONFIG_RELATIVE_PATH}: missing, not valid JSON, or without a "hooks" object`);
    return;
  }
  for (const [event, groups] of Object.entries(config)) {
    if (!projection.ZCODE_HOOK_EVENTS.includes(event)) {
      problems.push(`${HOOKS_CONFIG_RELATIVE_PATH}: ZCode fires no "${event}" event`);
    }
    for (const group of Array.isArray(groups) ? groups : []) {
      for (const hook of Array.isArray(group?.hooks) ? group.hooks : []) {
        if (!['command', 'process'].includes(hook?.type) || typeof hook.command !== 'string' || hook.command === '') {
          problems.push(`${HOOKS_CONFIG_RELATIVE_PATH}: ${event} hook is neither a command nor a process`);
          continue;
        }
        for (const arg of Array.isArray(hook.args) ? hook.args : []) {
          const script = arg.replace(`${PLUGIN_ROOT_VARIABLE}/`, '');
          if (arg !== script && !byPath.has(pluginPath(script))) {
            problems.push(`${HOOKS_CONFIG_RELATIVE_PATH}: ${event} hook points at ${script}, which the tree does not carry`);
          }
        }
      }
    }
  }
}

module.exports = Object.freeze({
  PLUGIN_NAME,
  MARKETPLACE_NAME,
  PLUGIN_SOURCE_SUBDIR,
  MANIFEST_RELATIVE_PATH,
  MARKETPLACE_RELATIVE_PATH,
  HOOKS_CONFIG_RELATIVE_PATH,
  PLUGIN_ROOT_VARIABLE,
  COMPONENT_DIRECTORIES,
  pluginCacheRoot,
  buildPluginJson,
  buildMarketplaceJson,
  buildPluginHooksJson,
  buildPluginArtifacts,
  buildMarketplaceArtifacts,
  findPluginTreeProblems,
});
