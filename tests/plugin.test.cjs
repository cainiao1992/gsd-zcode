'use strict';

/**
 * Unit tests for src/plugin.cjs — the ZCode plugin tree and its local marketplace.
 * Run with `npm test` (node --test).
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const eos = require('../src/eos.cjs');
const plugin = require('../src/plugin.cjs');
const p = require('../src/projection.cjs');

const CORE = eos.resolveCoreRoot();
const HOMEDIR = os.homedir();
const VERSION = '9.9.9';
/** The cache segment every engine reference in plugin content has to carry. */
const CACHE_SEGMENT = 'cli/plugins/cache/gsd-zcode-local/gsd-zcode/9.9.9';

const posix = (dir) => path.resolve(dir).replace(/\\/g, '/');
const escapeRe = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const byPathOf = (artifacts) => new Map(artifacts.map((a) => [a.relativePath, a.content]));
const hookEntries = (hooks) => Object.entries(hooks).flatMap(([event, groups]) =>
  groups.flatMap((g) => g.hooks.map((h) => ({ event, ...h }))));

test('plugin.json declares the component directories and leaves hooks to auto-discovery', () => {
  const art = plugin.buildPluginJson({ version: VERSION });

  assert.equal(art.relativePath, '.zcode-plugin/plugin.json');
  const manifest = JSON.parse(art.content);
  assert.match(manifest.name, /^[a-z0-9][a-z0-9._-]{0,127}$/);
  assert.equal(manifest.version, VERSION);
  assert.deepEqual([manifest.commands, manifest.skills, manifest.agents], ['./commands', './skills', './agents']);
  // ZCode picks up hooks/hooks.json on its own; the key is left out on purpose.
  assert.equal('hooks' in manifest, false);
  assert.equal(manifest.license, require('../package.json').license);
});

test('marketplace.json is a one-plugin local marketplace rooted at the stage', () => {
  const art = plugin.buildMarketplaceJson({ version: VERSION });

  assert.equal(art.relativePath, 'marketplace.json');
  const manifest = JSON.parse(art.content);
  assert.equal(manifest.name, 'gsd-zcode-local');
  // A relative string source: the form `zcode plugins marketplace add <dir>` resolves.
  assert.deepEqual(manifest.plugins.map(({ name, source, version }) => [name, source, version]), [
    ['gsd-zcode', './plugins/gsd-zcode', VERSION],
  ]);
});

test('pluginCacheRoot is where ZCode materializes the plugin, in posix form', () => {
  const root = path.join(os.tmpdir(), 'gsd-zcode plugin'); // spaces survive: no quoting happens here
  assert.equal(
    plugin.pluginCacheRoot(root, VERSION),
    `${posix(root)}/cli/plugins/cache/gsd-zcode-local/gsd-zcode/${VERSION}`,
  );
});

test('plugin content is baked to the cache path, which ZCode expands nowhere but hook argv', () => {
  const artifacts = plugin.buildPluginArtifacts({ coreRoot: CORE, root: path.join(HOMEDIR, '.zcode'), version: VERSION });
  const byPath = byPathOf(artifacts);
  const count = (prefix) => artifacts.filter((a) => a.relativePath.startsWith(prefix)).length;

  // One command and one skill per command source, one agent per roster entry —
  // counted from the sources so an upstream add/remove needs no edit here.
  const commandSources = fs.readdirSync(path.join(CORE, 'commands', 'gsd'))
    .filter((name) => name.endsWith('.md') && !name.endsWith('.compact.md')).length;
  assert.equal(count('commands/'), commandSources);
  assert.equal(count('skills/'), commandSources);
  const agentSources = fs.readdirSync(path.join(CORE, 'agents'))
    .filter((name) => name.startsWith('gsd-') && name.endsWith('.md') && !name.endsWith('.compact.md')).length;
  assert.equal(count('agents/'), agentSources);
  assert.ok(count('gsd-core/') > 800);
  assert.ok(byPath.has('hooks/hooks.json'));
  assert.equal(byPath.get('gsd-core/.gsd-runtime'), 'zcode\n');
  // ZCode has no plugin-bin-on-PATH convention to carry a bare `gsd_run`.
  assert.equal(byPath.has('bin/gsd_run'), false);

  const segment = escapeRe(CACHE_SEGMENT);
  const planPhase = byPath.get('gsd-core/workflows/plan-phase.md');
  assert.match(byPath.get('commands/gsd-plan-phase.md'), new RegExp(`@[^\\s]*${segment}/gsd-core/workflows/plan-phase\\.md`));
  assert.match(planPhase, new RegExp(`^GSD_TOOLS="[^"]*${segment}/gsd-core/bin/gsd-tools\\.cjs"; gsd_run\\(\\) \\{ node "\\$GSD_TOOLS" "\\$@"; \\}$`, 'm'));
  // The cache is on none of the shim's own search paths.
  assert.match(planPhase, new RegExp(`_GSD_ENGINE_ROOT="[^"]*${segment}"`));

  // ZCode expands the plugin root in hook argv only. A command, skill or agent
  // that leaned on it would be left holding the literal token.
  const authored = (a) => /^(commands|skills|agents|hooks\/hooks\.json)/.test(a.relativePath);
  assert.deepEqual(artifacts.filter((a) => authored(a) && a.content.includes(plugin.PLUGIN_ROOT_VARIABLE)).map((a) => a.relativePath),
    ['hooks/hooks.json']);
});

test('a storage root outside $HOME gets its absolute cache path baked in', () => {
  const root = path.join(os.tmpdir(), 'gsd-zcode-plugin-root');
  const cache = plugin.pluginCacheRoot(root, VERSION);
  const byPath = byPathOf(plugin.buildPluginArtifacts({ coreRoot: CORE, root, version: VERSION }));
  const planPhase = byPath.get('gsd-core/workflows/plan-phase.md');

  assert.ok(planPhase.includes(`GSD_TOOLS="${cache}/gsd-core/bin/gsd-tools.cjs"; gsd_run() { node "$GSD_TOOLS" "$@"; }`));
  assert.ok(planPhase.includes(`_GSD_ENGINE_ROOT="${cache}"`));
  // An absolute root is spelled absolutely. (The shim's own search list names
  // `$HOME` whatever the root is; only the pinned paths matter here.)
  assert.equal(/(?:GSD_TOOLS|_GSD_ENGINE_ROOT)="\$HOME/.test(planPhase), false);
});

test('hooks.json registers the same process hooks, based at the plugin root', () => {
  const art = plugin.buildPluginHooksJson({ coreRoot: CORE });

  assert.equal(art.relativePath, 'hooks/hooks.json');
  const { hooks } = JSON.parse(art.content);
  // Every registered event is one ZCode fires; the engine table may add events
  // (e.g. the 1.25.0 Stop pause hook), but the core three must always be present.
  const events = Object.keys(hooks);
  assert.ok(events.every((event) => p.ZCODE_HOOK_EVENTS.includes(event)), `unexpected events: ${events}`);
  for (const core of ['SessionStart', 'PreToolUse', 'PostToolUse']) {
    assert.ok(events.includes(core), `core event ${core} missing`);
  }
  const entries = hookEntries(hooks);
  assert.ok(entries.some((h) => h.args[0].endsWith('/hooks/gsd-prompt-guard.js')));
  assert.ok(entries.some((h) => h.args[0].endsWith('/hooks/gsd-path-export.js')), 'SessionStart hooks travel too');
  for (const hook of entries) {
    assert.equal(hook.type, 'process');
    // A literal path under the plugin root: the host expands the variable in argv.
    assert.equal(hook.args[0], `${plugin.PLUGIN_ROOT_VARIABLE}/hooks/${hook.args[0].split('/').pop()}`);
    assert.equal(hook.args.length, 1);
  }
});

test('the marketplace tree is marketplace.json plus the plugin under plugins/gsd-zcode', () => {
  const artifacts = plugin.buildMarketplaceArtifacts({ coreRoot: CORE, root: path.join(HOMEDIR, '.zcode'), version: VERSION });
  const paths = artifacts.map((a) => a.relativePath);

  assert.equal(paths[0], 'marketplace.json');
  assert.ok(paths.slice(1).every((rel) => rel.startsWith('plugins/gsd-zcode/')));
  assert.ok(paths.includes('plugins/gsd-zcode/.zcode-plugin/plugin.json'));
  assert.ok(paths.includes('plugins/gsd-zcode/hooks/hooks.json'));
  // The host refuses an install whose entry and manifest disagree.
  const [marketplace] = JSON.parse(artifacts[0].content).plugins;
  const manifest = JSON.parse(artifacts[paths.indexOf('plugins/gsd-zcode/.zcode-plugin/plugin.json')].content);
  assert.equal(marketplace.name, manifest.name);
  assert.equal(marketplace.version, manifest.version);
});

test('findPluginTreeProblems accepts the generated tree', () => {
  const artifacts = plugin.buildMarketplaceArtifacts({ coreRoot: CORE, root: path.join(HOMEDIR, '.zcode'), version: VERSION });

  assert.deepEqual(plugin.findPluginTreeProblems(artifacts), []);
});

test('a model plan reaches the plugin tree, and only the agents it names', () => {
  const root = path.join(HOMEDIR, '.zcode');
  const agentModels = { 'gsd-planner': { model: 'account:bigmodel-individual-coding-plan/GLM-5.4', thoughtLevel: 'max' } };

  const planned = byPathOf(plugin.buildMarketplaceArtifacts({ coreRoot: CORE, root, version: VERSION, agentModels }));
  const plain = byPathOf(plugin.buildMarketplaceArtifacts({ coreRoot: CORE, root, version: VERSION }));

  assert.match(planned.get('plugins/gsd-zcode/agents/gsd-planner.md'), /\nmodel: account:bigmodel-individual-coding-plan\/GLM-5\.4\nthoughtLevel: max\n---/);
  assert.equal(planned.get('plugins/gsd-zcode/agents/gsd-executor.md'), plain.get('plugins/gsd-zcode/agents/gsd-executor.md'));
  assert.doesNotMatch(plain.get('plugins/gsd-zcode/agents/gsd-planner.md'), /\nmodel:|\nthoughtLevel:/);
  assert.deepEqual(plugin.findPluginTreeProblems([...planned].map(([relativePath, content]) => ({ relativePath, content }))), []);
});

test('findPluginTreeProblems reports what would make ZCode drop or refuse a component', () => {
  const good = plugin.buildMarketplaceArtifacts({ coreRoot: CORE, root: path.join(HOMEDIR, '.zcode'), version: VERSION });
  const at = (suffix) => good.findIndex((a) => a.relativePath.endsWith(suffix));
  const withContent = (suffix, transform) => good.map((a, i) => (i === at(suffix) ? { ...a, content: transform(a.content) } : a));
  const drop = (suffix) => good.filter((a) => !a.relativePath.endsWith(suffix));

  const cases = [
    ['manifest name the host rejects', withContent('/.zcode-plugin/plugin.json', (c) => c.replace('"gsd-zcode"', '"GSD_ZCode"')), /plugin\.json: name/],
    ['manifest pointing at a missing directory', withContent('/.zcode-plugin/plugin.json', (c) => c.replace('"./skills"', '"./nope"')), /nope/],
    ['command file the host cannot name', good.map((a) => (a.relativePath.endsWith('/commands/gsd-plan-phase.md')
      ? { ...a, relativePath: a.relativePath.replace('gsd-plan-phase.md', 'Plan_Phase.md') } : a)), /Plan_Phase\.md/],
    ['command without a description', withContent('/commands/gsd-plan-phase.md', (c) => c.replace(/^description:.*$/m, '')), /gsd-plan-phase\.md: description/],
    ['skill whose description runs past the host limit', withContent('/skills/gsd-help/SKILL.md', (c) => c.replace(/^description:.*$/m, `description: ${'x'.repeat(1025)}`)), /gsd-help\/SKILL\.md: description/],
    ['agent without a name', withContent('/agents/gsd-executor.md', (c) => c.replace(/^name:.*$/m, '')), /gsd-executor\.md: name/],
    ['agent model without a reasoning level', withContent('/agents/gsd-executor.md', (c) => c.replace(/^color:.*$/m, 'color: yellow\nmodel: account:p/m')), /gsd-executor\.md: model .*thoughtLevel/],
    ['agent model that names no provider', withContent('/agents/gsd-executor.md', (c) => c.replace(/^color:.*$/m, 'color: yellow\nmodel: GLM-5.4\nthoughtLevel: max')), /gsd-executor\.md: model/],
    ['hook event ZCode never fires', withContent('/hooks/hooks.json', (c) => JSON.stringify({ hooks: { SubagentStop: [{ hooks: [{ type: 'process', command: 'node', args: [`${plugin.PLUGIN_ROOT_VARIABLE}/hooks/gsd-prompt-guard.js`] }] }] } })), /SubagentStop/],
    ['hook pointing at a file the tree does not carry', withContent('/hooks/hooks.json', (c) => c.replaceAll('gsd-prompt-guard.js', 'gsd-missing.js')), /gsd-missing\.js/],
    ['no manifest at all', drop('/.zcode-plugin/plugin.json'), /plugin\.json/],
  ];
  for (const [label, artifacts, expected] of cases) {
    const problems = plugin.findPluginTreeProblems(artifacts);
    assert.ok(problems.some((problem) => expected.test(problem)), `${label}: ${JSON.stringify(problems)}`);
  }
});
