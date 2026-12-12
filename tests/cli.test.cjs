'use strict';

/**
 * Unit tests for bin/gsd-zcode.cjs — argument handling, target resolution, the
 * ZCode CLI locator, and the config.json hook surgery.
 * Run with `npm test` (node --test).
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const cli = require('../bin/gsd-zcode.cjs');
const eos = require('../src/eos.cjs');
const plugin = require('../src/plugin.cjs');
const throwawayDir = require('./helpers/throwaway.cjs');

const CORE = eos.resolveCoreRoot();
const PROVIDER = 'account:bigmodel-individual-coding-plan';
/** Where the desktop app keeps the builtin catalog it refreshed from the CDN. */
const ACTIVE_CATALOG = path.join('.zcode', 'v2', 'runtime', 'provider', 'windows-x86_64', '4.2.0', 'endpoint-test', 'zcode-builtin.json');
/** The parts of zcode-builtin.json the confirmation reads, in the host's shape. */
const BUILTIN_CATALOG = fs.readFileSync(path.join(__dirname, 'fixtures', 'zcode-builtin.json'), 'utf8');
/** A provider_config.json overlay: exact (provider, model) rules and an optional default selection. */
const overlay = (providerModelRules, defaultModelSelection) => JSON.stringify({
  schemaVersion: 1,
  config: { modelConfigRules: { providerModelRules }, ...(defaultModelSelection ? { defaultModelSelection } : {}) },
});

const posix = (dir) => path.resolve(dir).replace(/\\/g, '/');
const readJson = (file) => JSON.parse(fs.readFileSync(file, 'utf8'));
const hookScripts = (config) => Object.values(config.hooks.events)
  .flatMap((groups) => groups.flatMap((g) => g.hooks.map((h) => (h.args ?? [h.command])[0])));

/** A temp tree with one file per relative path; returns its root. */
const tree = (files) => {
  const root = throwawayDir('gsd-zcode-cli-');
  for (const [rel, content] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
    fs.writeFileSync(path.join(root, rel), content);
  }
  return root;
};

test('parseArgs reads command, --root, --force, --plugin and --stage', () => {
  assert.deepEqual(cli.parseArgs(['install', '--root', '/tmp/x', '--force']), {
    command: 'install', root: '/tmp/x', force: true, plugin: false, stage: null, provider: null, models: true, error: null,
  });
  assert.deepEqual(cli.parseArgs(['install', '--root=/tmp/y', '--plugin', '--stage', '/tmp/s']), {
    command: 'install', root: '/tmp/y', force: false, plugin: true, stage: '/tmp/s', provider: null, models: true, error: null,
  });
  assert.deepEqual(cli.parseArgs(['doctor']), {
    command: 'doctor', root: null, force: false, plugin: false, stage: null, provider: null, models: true, error: null,
  });
});

test('parseArgs reads --provider and --no-models', () => {
  assert.deepEqual(cli.parseArgs(['install', '--provider', 'bigmodel-api', '--no-models']), {
    command: 'install', root: null, force: false, plugin: false, stage: null, provider: 'bigmodel-api', models: false, error: null,
  });
  assert.equal(cli.parseArgs(['install', '--provider=zai-api']).provider, 'zai-api');
  for (const argv of [['install', '--provider'], ['install', '--provider', '--plugin']]) {
    assert.match(cli.parseArgs(argv).error, /--provider expects a provider id/);
  }
});

test('parseArgs rejects a directory flag that is missing its value', () => {
  for (const flag of ['--root', '--stage']) {
    assert.match(cli.parseArgs(['install', flag, '--force']).error, new RegExp(`${flag} expects a directory`));
    assert.match(cli.parseArgs(['install', flag]).error, new RegExp(`${flag} expects a directory`));
  }
  assert.equal(cli.parseArgs(['install', '--stage=/tmp/s']).error, null);
});

test('resolveRoot honours --root first, then ZCODE_STORAGE_DIR, then ~/.zcode', () => {
  assert.equal(cli.resolveRoot('/flag/dir', { ZCODE_STORAGE_DIR: '/env/dir' }), path.resolve('/flag/dir'));
  assert.equal(cli.resolveRoot(null, { ZCODE_STORAGE_DIR: '/env/dir' }), path.resolve('/env/dir'));
  assert.equal(cli.resolveRoot(null, {}), path.join(os.homedir(), '.zcode'));
  assert.equal(cli.resolveRoot(null, { ZCODE_STORAGE_DIR: '~/from-env' }), path.join(os.homedir(), 'from-env'));
  // A bare `~foo` is a user name, not a home reference — must not be expanded.
  assert.equal(cli.resolveRoot(null, { ZCODE_STORAGE_DIR: '/tmp/~keep' }), path.resolve('/tmp/~keep'));
});

test('resolveZcodeCli runs ZCODE_CLI when it is a script, and flags the desktop bundle as Electron', () => {
  const root = tree({
    'cli-entry.cjs': '',
    'ZCode.exe': '',
    'resources/glm/zcode.cjs': '',
  });
  // An empty PATH keeps the `zcode`-on-PATH probe out of the picture.
  const env = { PATH: path.join(root, 'no-such-dir'), ZCODE_WINDOWS_APP_INSTALL_DIR: root };

  const script = cli.resolveZcodeCli({ ...env, ZCODE_CLI: path.join(root, 'cli-entry.cjs') }, 'win32');
  assert.deepEqual(script, { command: process.execPath, prefixArgs: [path.join(root, 'cli-entry.cjs')], electron: false, label: path.join(root, 'cli-entry.cjs') });

  const bundle = cli.resolveZcodeCli(env, 'win32');
  assert.equal(bundle.command, path.join(root, 'ZCode.exe'));
  assert.deepEqual(bundle.prefixArgs, [path.join(root, 'resources', 'glm', 'zcode.cjs')]);
  assert.equal(bundle.electron, true, 'the app binary only runs its CLI as node');
});

test('resolveZcodeCli reports nothing found rather than guessing a path', () => {
  const root = tree({});
  const env = { PATH: path.join(root, 'no-such-dir'), ZCODE_WINDOWS_APP_INSTALL_DIR: root };
  assert.equal(cli.resolveZcodeCli(env, 'win32'), null);
  assert.equal(cli.resolveZcodeCli(env, 'linux'), null);
  // A ZCODE_CLI that points nowhere is a configuration error, not a reason to fall back.
  assert.throws(() => cli.resolveZcodeCli({ ...env, ZCODE_CLI: path.join(root, 'missing') }, 'win32'), /ZCODE_CLI points at a missing file/);
});

test('userConfigPath follows the home directory, never the storage root', () => {
  const home = path.join(os.tmpdir(), 'gsd-zcode-home-u');
  assert.equal(cli.userConfigPath(home), path.join(home, '.zcode', 'cli', 'config.json'));
});

test('readConfig returns {} for a missing file and refuses to guess at a broken one', () => {
  const root = tree({ 'cli/config.json': '{"model":"x","hooks":{"enabled":false,"events":{}}}' });
  const existing = path.join(root, 'cli', 'config.json');
  assert.deepEqual(cli.readConfig(path.join(tree({}), 'cli', 'config.json')), {});
  assert.deepEqual(cli.readConfig(existing), { model: 'x', hooks: { enabled: false, events: {} } });

  const broken = tree({ 'cli/config.json': '{"model":' });
  assert.throws(() => cli.readConfig(path.join(broken, 'cli', 'config.json')), /config\.json is not valid JSON/);
});

test('wireHooks and unwireHooks edit the user config while the scripts live in the storage root', () => {
  const home = tree({});
  const root = tree({});
  const configPath = cli.userConfigPath(home);
  const gsdHooks = {
    PreToolUse: [{ matcher: 'Write', hooks: [{ type: 'process', command: 'node', args: [`${posix(root)}/hooks/gsd-prompt-guard.js`] }] }],
  };

  // A config the install created itself is removed again, empty directories and all.
  const created = cli.wireHooks(configPath, root, gsdHooks);
  assert.deepEqual(created.record, { config: configPath, existed: false, enabledWas: null });
  assert.equal(readJson(configPath).hooks.enabled, true);
  assert.equal(cli.unwireHooks(configPath, root, created.record), 1);
  assert.equal(fs.existsSync(path.join(home, '.zcode')), false);

  // A config the user had keeps its own flag and entries.
  const userConfig = { hooks: { enabled: true, events: { Stop: [{ hooks: [{ type: 'command', command: 'echo user' }] }] } } };
  fs.mkdirSync(path.dirname(configPath), { recursive: true });
  fs.writeFileSync(configPath, JSON.stringify(userConfig));
  const shared = cli.wireHooks(configPath, root, gsdHooks);
  assert.deepEqual(shared.record, { config: configPath, existed: true, enabledWas: true });
  cli.unwireHooks(configPath, root, shared.record);
  assert.deepEqual(readJson(configPath), userConfig);
});

test('stripGsdHooks removes only this root\'s GSD entries and leaves the enabled flag alone', () => {
  const root = '/tmp/zs-strip';
  const config = {
    model: 'x',
    hooks: {
      enabled: true,
      events: {
        PreToolUse: [
          {
            matcher: 'Write',
            hooks: [
              { type: 'process', command: 'node', args: [`${root}/hooks/gsd-prompt-guard.js`], timeoutMs: 120000 },
              { type: 'command', command: 'echo user-owned' },
            ],
          },
          { matcher: 'Bash', hooks: [{ type: 'process', command: 'bash', args: [`${root}/hooks/gsd-validate-commit.sh`] }] },
        ],
        SessionStart: [{ hooks: [{ type: 'process', command: 'node', args: [`${root}/hooks/gsd-path-export.js`] }] }],
      },
    },
  };

  const { config: cleaned, removed } = cli.stripGsdHooks(config, root);  assert.equal(removed, 3);
  assert.equal(cleaned.model, 'x');
  assert.equal(cleaned.hooks.enabled, true);
  assert.deepEqual(Object.keys(cleaned.hooks.events), ['PreToolUse'], 'an event emptied by the strip goes away');
  assert.deepEqual(hookScripts(cleaned), ['echo user-owned']);
});

test('stripGsdHooks is a no-op for a config without hooks', () => {
  const { config, removed } = cli.stripGsdHooks({ model: 'x' }, '/tmp/zs-none');
  assert.deepEqual(config, { model: 'x' });
  assert.equal(removed, 0);
});

test('mergeHooksIntoConfig enables hooks and adds each entry once, beside the user\'s own', () => {
  const config = { model: 'x', hooks: { enabled: false, events: { PreToolUse: [{ matcher: 'Write', hooks: [{ type: 'command', command: 'echo user' }] }] } } };
  const gsdHooks = {
    PreToolUse: [{ matcher: 'Write', hooks: [{ type: 'process', command: 'node', args: ['/r/hooks/gsd-a.js'] }] }],
    SessionStart: [{ hooks: [{ type: 'process', command: 'node', args: ['/r/hooks/gsd-b.js'] }] }],
  };

  const merged = cli.mergeHooksIntoConfig(structuredClone(config), gsdHooks);
  assert.equal(merged.hooks.enabled, true, 'ZCode runs no config hook unless enabled is true');
  assert.equal(merged.model, 'x');
  assert.deepEqual(merged.hooks.events.PreToolUse[0].hooks.map((h) => (h.args ?? [h.command])[0]), ['echo user', '/r/hooks/gsd-a.js']);
  assert.equal(merged.hooks.events.SessionStart.length, 1);

  // Idempotent: merging the same hooks again adds nothing.
  cli.mergeHooksIntoConfig(merged, gsdHooks);
  assert.equal(hookScripts(merged).length, 3);
});

test('restoreHooksEnabled puts the flag back the way the install found it', () => {
  // No hooks config before the install: the key goes away entirely.
  assert.deepEqual(cli.restoreHooksEnabled({ model: 'x', hooks: { enabled: true, events: {} } }, undefined), { model: 'x' });
  // Disabled before: disabled again, user entries kept.
  const disabled = cli.restoreHooksEnabled(
    { hooks: { enabled: true, events: { Stop: [{ hooks: [{ type: 'command', command: 'echo user' }] }] } } }, false);
  assert.equal(disabled.hooks.enabled, false);
  assert.equal(disabled.hooks.events.Stop.length, 1);
  // Enabled before with the user's own entries: stays enabled.
  const enabled = cli.restoreHooksEnabled(
    { hooks: { enabled: true, events: { Stop: [{ hooks: [{ type: 'command', command: 'echo user' }] }] } } }, true);
  assert.equal(enabled.hooks.enabled, true);
});

test('writeRuntimeDefaults sets what a non-Claude runtime needs, and keeps what it finds', () => {
  // Without resolve_model_ids:"omit" the engine falls through to Claude's tier
  // aliases and hands ZCode subagents `opus`/`sonnet`.
  const home = tree({});
  assert.deepEqual(cli.writeRuntimeDefaults({ homedir: home }), { resolve_model_ids: true, runtime: true });
  assert.deepEqual(readJson(cli.gsdDefaultsPath(home)), { resolve_model_ids: 'omit', runtime: 'zcode' });
  // The sidecar is gsd-core's own format, so its uninstaller can read what this wrote.
  assert.deepEqual(readJson(path.join(home, '.gsd', 'defaults-provenance.json')), {
    version: 1,
    keys: {
      resolve_model_ids: { setValue: 'omit', runtimes: ['gsd-zcode'] },
      runtime: { setValue: 'zcode', runtimes: ['gsd-zcode'] },
    },
  });

  // An explicit `true` opt-in and another runtime's choice are the user's to keep.
  const shared = tree({
    '.gsd/defaults.json': '{"resolve_model_ids":true,"runtime":"codex","model_profile":"quality"}',
    '.gsd/defaults-provenance.json': '{"version":1,"keys":{"runtime":{"setValue":"codex","runtimes":["codex"]}}}',
  });
  assert.deepEqual(cli.writeRuntimeDefaults({ homedir: shared }), {});
  assert.deepEqual(readJson(cli.gsdDefaultsPath(shared)), { resolve_model_ids: true, runtime: 'codex', model_profile: 'quality' });
  // …but this install now relies on that runtime default, and says so.
  assert.deepEqual(readJson(path.join(shared, '.gsd', 'defaults-provenance.json')).keys.runtime.runtimes, ['codex', 'gsd-zcode']);
});

test('revertRuntimeDefaults undoes only what this install set, and only when nobody else needs it', () => {
  // Fresh install, nothing else in the file: the file and its directory go.
  const alone = tree({});
  cli.writeRuntimeDefaults({ homedir: alone });
  assert.deepEqual(cli.revertRuntimeDefaults({ homedir: alone }), ['resolve_model_ids', 'runtime']);
  assert.equal(fs.existsSync(path.join(alone, '.gsd')), false);

  // Another runtime still relies on `runtime`; the user changed `resolve_model_ids`.
  const shared = tree({
    '.gsd/defaults.json': '{"resolve_model_ids":true,"runtime":"zcode","model_profile":"quality"}',
    '.gsd/defaults-provenance.json': JSON.stringify({
      version: 1,
      keys: {
        resolve_model_ids: { setValue: 'omit', runtimes: ['gsd-zcode'] },
        runtime: { setValue: 'zcode', runtimes: ['codex', 'gsd-zcode'] },
      },
    }),
  });
  assert.deepEqual(cli.revertRuntimeDefaults({ homedir: shared }), []);
  assert.deepEqual(readJson(cli.gsdDefaultsPath(shared)), { resolve_model_ids: true, runtime: 'zcode', model_profile: 'quality' });
  assert.deepEqual(readJson(path.join(shared, '.gsd', 'defaults-provenance.json')), {
    version: 1,
    keys: { runtime: { setValue: 'zcode', runtimes: ['codex'] } },
  });

  // With nothing recorded there is nothing to undo.
  assert.deepEqual(cli.revertRuntimeDefaults({ homedir: tree({}) }), []);
});

test('appliedDispatch is the engine registry entry, negotiated by the engine itself', () => {
  const ctx = eos.initialize();
  const applied = cli.appliedDispatch(ctx);
  // Every `undocumented` in the shipped zcode entry degrades closed.
  assert.deepEqual(applied.dispatch, {
    namedDispatch: true, nested: false, maxDepth: 0, background: false, subagentToolkit: 'full',
    backgroundDispatch: false, isolation: 'none', maxConcurrency: 1,
  });
  assert.equal(applied.flattened, true, 'no depth budget: waves run inline');

  // Where this package's declaration and the registry actually disagree. Both
  // flatten for ZCode; background dispatch is the one lagging axis.
  const declared = ctx.negotiation.effective.dispatch;
  assert.deepEqual(Object.keys(declared).filter((axis) => declared[axis] !== applied.dispatch[axis]), ['background']);
});

test('installedSurfaces sees the traditional manifest and the plugin registry, in one root', () => {
  const root = tree({});
  assert.deepEqual(cli.installedSurfaces(root), []);

  fs.writeFileSync(path.join(root, cli.MANIFEST_NAME), JSON.stringify({ files: [] }));
  assert.deepEqual(cli.installedSurfaces(root), ['traditional']);

  const cache = plugin.pluginCacheRoot(root, '0.1.0');
  fs.mkdirSync(path.join(root, 'cli', 'plugins'), { recursive: true });
  fs.mkdirSync(cache, { recursive: true });
  fs.writeFileSync(path.join(root, 'cli', 'plugins', 'installed_plugins.json'), JSON.stringify({
    plugins: [{ id: 'visualize@zcode-plugins-official' }, { id: 'gsd-zcode@gsd-zcode-local', installPath: cache }],
  }));
  assert.deepEqual(cli.installedSurfaces(root), ['traditional', 'plugin']);
});

test('otherGsdPlugins names a foreign plugin that registers the same /gsd-* surface', () => {
  const root = tree({ 'cli/plugins/installed_plugins.json': JSON.stringify({
    version: 1,
    plugins: [{ id: 'gsd-core@gsd-core' }, { id: 'visualize@zcode-plugins-official' }],
  }) });
  assert.deepEqual(cli.otherGsdPlugins(root), ['gsd-core@gsd-core']);
  assert.deepEqual(cli.otherGsdPlugins(tree({})), []);
});

test('resolveAgentModels pins nothing it cannot confirm, and says why', () => {
  // No ZCode catalog anywhere: the default spelling stays out, because a
  // selection ZCode cannot resolve stops the subagent from starting.
  const bare = tree({});
  const unconfirmed = cli.resolveAgentModels({ coreRoot: CORE, homedir: bare, env: {}, platform: 'linux' });
  assert.equal(unconfirmed.plan, null);
  assert.ok(unconfirmed.notes.some((note) => /--provider/.test(note)), JSON.stringify(unconfirmed.notes));

  // A provider named explicitly is the user's call: pinned, with a warning.
  const explicit = cli.resolveAgentModels({ coreRoot: CORE, provider: 'bigmodel-api', homedir: bare, env: {}, platform: 'linux' });
  assert.equal(explicit.plan['gsd-planner'].model, 'bigmodel-api/GLM-5.4');
  assert.equal(explicit.notes.length, 1);

  const optedOut = cli.resolveAgentModels({ coreRoot: CORE, pinModels: false, homedir: tree({ [ACTIVE_CATALOG]: BUILTIN_CATALOG }) });
  assert.equal(optedOut.plan, null);
  assert.deepEqual(optedOut.notes, []);
});

test('resolveAgentModels pins the plan the host catalog confirms', () => {
  const home = tree({ [ACTIVE_CATALOG]: BUILTIN_CATALOG });

  const result = cli.resolveAgentModels({ coreRoot: CORE, homedir: home, env: {}, platform: 'linux' });

  assert.deepEqual(result.notes, []);
  assert.equal(result.providerId, PROVIDER);
  assert.equal(cli.describeModelPlan(result.plan), '9 on GLM-5.4 (max), 27 on GLM-5.3-Flash (13 max, 14 low)');
});

test('resolveAgentModels follows the default provider and refuses what the overlay disables', () => {
  const apiHome = tree({
    [ACTIVE_CATALOG]: BUILTIN_CATALOG,
    '.zcode/v2/provider_config.json': overlay([
      { providerId: 'bigmodel-api', modelId: 'GLM-5.4', config: { enabled: true } },
      { providerId: 'bigmodel-api', modelId: 'GLM-5.3-Flash', config: { enabled: true } },
    ], { providerId: 'bigmodel-api', modelId: 'GLM-5.4' }),
  });
  const api = cli.resolveAgentModels({ coreRoot: CORE, homedir: apiHome, env: {}, platform: 'linux' });
  assert.equal(api.providerId, 'bigmodel-api');
  assert.deepEqual(api.notes, []);

  const disabled = tree({
    [ACTIVE_CATALOG]: BUILTIN_CATALOG,
    '.zcode/v2/provider_config.json': overlay([{ providerId: PROVIDER, modelId: 'GLM-5.3-Flash', config: { enabled: false } }]),
  });
  const refused = cli.resolveAgentModels({ coreRoot: CORE, homedir: disabled, env: {}, platform: 'linux' });
  assert.equal(refused.plan, null);
  assert.ok(refused.notes.some((note) => /GLM-5\.3-Flash is disabled/.test(note)), JSON.stringify(refused.notes));
});

test('inspectAgentModels re-checks what an install pinned against the catalog', () => {
  const catalogHome = tree({ [ACTIVE_CATALOG]: BUILTIN_CATALOG });
  const agents = path.join(tree({
    'agents/gsd-planner.md': `---\nname: gsd-planner\nmodel: ${PROVIDER}/GLM-5.4\nthoughtLevel: max\n---\n`,
    'agents/gsd-plan-checker.md': `---\nname: gsd-plan-checker\nmodel: ${PROVIDER}/GLM-5.3-Flash\nthoughtLevel: low\n---\n`,
  }), 'agents');

  const healthy = cli.inspectAgentModels(agents, { homedir: catalogHome, env: {}, platform: 'linux' });

  assert.equal(healthy.failed, false);
  assert.ok(healthy.lines.some((line) => /1 on GLM-5\.4 \(max\), 1 on GLM-5\.3-Flash \(low\)/.test(line)), JSON.stringify(healthy.lines));

  // The overlay turned Flash off since the install: ZCode would now refuse the subagent.
  const changed = tree({
    [ACTIVE_CATALOG]: BUILTIN_CATALOG,
    '.zcode/v2/provider_config.json': overlay([{ providerId: PROVIDER, modelId: 'GLM-5.3-Flash', config: { enabled: false } }]),
  });
  const stale = cli.inspectAgentModels(agents, { homedir: changed, env: {}, platform: 'linux' });
  assert.equal(stale.failed, true);
  assert.ok(stale.lines.some((line) => /GLM-5\.3-Flash is disabled/.test(line)), JSON.stringify(stale.lines));

  const none = cli.inspectAgentModels(path.join(tree({ 'agents/gsd-planner.md': '---\nname: gsd-planner\n---\n' }), 'agents'), { homedir: catalogHome, env: {}, platform: 'linux' });
  assert.equal(none.failed, false);
  assert.ok(none.lines.some((line) => /none pinned/.test(line)), JSON.stringify(none.lines));
});
