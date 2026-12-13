'use strict';

/**
 * End-to-end install/uninstall round-trips of bin/gsd-zcode.cjs against throwaway
 * storage roots, including the plugin flow against a stub ZCode CLI.
 * Run with `npm test` (node --test).
 *
 * Every run gets a throwaway HOME. ZCode keeps its user config — the file the
 * GSD hooks are registered in — at `~/.zcode/cli/config.json` whatever the
 * storage root is, so a test that used the real home would edit the real one.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync, spawnSync } = require('node:child_process');

const BIN = path.join(__dirname, '..', 'bin', 'gsd-zcode.cjs');
const STUB = path.join(__dirname, 'fixtures', 'stub-zcode.cjs');
const cli = require('../bin/gsd-zcode.cjs');
const eos = require('../src/eos.cjs');
const models = require('../src/models.cjs');
const projection = require('../src/projection.cjs');
const PKG = require('../package.json');
const CORE = eos.resolveCoreRoot();
const CORE_VERSION = projection.readPackageVersion({ coreRoot: CORE });
const PLUGIN_ID = 'gsd-zcode@gsd-zcode-local';
const STAGE_NAME = 'gsd-zcode-plugin';

const posix = (dir) => path.resolve(dir).split(path.sep).join('/');
const escapeRe = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const tmp = (prefix) => fs.mkdtempSync(path.join(os.tmpdir(), prefix));
const readJson = (file) => JSON.parse(fs.readFileSync(file, 'utf8'));

/** Command sources the projection ships; skills are one per command. */
const SHIPPED_COMMANDS = fs.readdirSync(path.join(CORE, 'commands', 'gsd'))
  .filter((name) => name.endsWith('.md') && !name.endsWith('.compact.md')).length;

/** A throwaway HOME plus a clean CLI environment, so neither `os.homedir()` nor an inherited override reaches anything real. */
const fakeHome = (extra = {}) => {
  const home = tmp('gsd-zcode-home-');
  const env = { ...process.env, ...extra, [process.platform === 'win32' ? 'USERPROFILE' : 'HOME']: home };
  delete env.ZCODE_STORAGE_DIR;
  delete env.ZCODE_CLI;
  delete env.GSD_HOME;
  return { home, env };
};

/** Run the CLI; returns { status, stdout, stderr }. */
const run = (args, env) => {
  const result = spawnSync(process.execPath, [BIN, ...args], { encoding: 'utf8', env });
  return { status: result.status, stdout: result.stdout, stderr: result.stderr };
};

const ok = (args, env) => {
  const result = run(args, env);
  assert.equal(result.status, 0, `${args.join(' ')}\n${result.stderr}${result.stdout}`);
  return result;
};

/** Run shell lines in git-bash under a controlled HOME and project directory. */
const inBash = (lines, { home, project }) => execFileSync(process.env.CLAUDE_CODE_GIT_BASH_PATH || 'bash', ['-c', lines.join('\n')], {
  encoding: 'utf8',
  env: { PATH: process.env.PATH, HOME: posix(home), RUNTIME_DIR: posix(project) },
  stdio: ['ignore', 'pipe', 'pipe'],
});

const shimLineOf = (workflow) => fs.readFileSync(workflow, 'utf8').split('\n')
  .find((line) => line.startsWith('_GSD_SHIM_NAME='));
const bootstrapLineOf = (workflow) => fs.readFileSync(workflow, 'utf8').split('\n')
  .find((line) => line.startsWith('GSD_TOOLS=') && line.includes('gsd_run()'));

const configOf = (home) => path.join(home, '.zcode', 'cli', 'config.json');
const hookScripts = (config) => Object.values(config.hooks.events)
  .flatMap((groups) => groups.flatMap((g) => g.hooks.map((h) => (h.args ?? [h.command])[0])));
const identityOf = (engineEntry) => execFileSync(process.execPath, [engineEntry, 'runtime-identity', '--raw'], { encoding: 'utf8' });

const PROVIDER = 'account:bigmodel-individual-coding-plan';
// The plan every install derives from gsd-core's own AGENT_DEFAULT_TIERS, so a
// new or removed agent never needs a test edit — only a divergence fails.
const PLAN = models.buildAgentModelPlan({
  agentNames: projection.agentIds(CORE),
  tiers: projection.loadEngine(CORE).modelCatalog.AGENT_DEFAULT_TIERS,
  providerId: PROVIDER,
});
/** PLAN flattened to the `<modelId> <level>` counts `pinnedIn` yields. */
const PINNED = Object.fromEntries(Object.entries(models.countModelPlan(PLAN))
  .flatMap(([modelId, levels]) => Object.entries(levels).map(([level, count]) => [`${modelId} ${level}`, count])));
const PINNED_LINE = `Subagent models: ${cli.describeModelPlan(PLAN)}`;

/** What the agents in a directory are pinned to: `{ '<model> <level>': count }`. */
const pinnedIn = (agentDir) => fs.readdirSync(agentDir)
  .map((name) => models.readAgentModel(fs.readFileSync(path.join(agentDir, name), 'utf8')))
  .filter(({ model }) => model !== '')
  .reduce((counts, { model, thoughtLevel }) => {
    const key = `${model.slice(model.lastIndexOf('/') + 1)} ${thoughtLevel}`;
    return { ...counts, [key]: (counts[key] ?? 0) + 1 };
  }, {});

/** Give a throwaway HOME the catalog the desktop app would have written, plus an optional overlay. */
const withCatalog = (home, providerModelRules) => {
  const v2 = path.join(home, '.zcode', 'v2');
  const active = path.join(v2, 'runtime', 'provider', 'windows-x86_64', '4.2.0', 'endpoint-test');
  fs.mkdirSync(active, { recursive: true });
  fs.writeFileSync(path.join(active, 'zcode-builtin.json'), fs.readFileSync(path.join(__dirname, 'fixtures', 'zcode-builtin.json')));
  if (providerModelRules) {
    fs.writeFileSync(path.join(v2, 'provider_config.json'),
      JSON.stringify({ schemaVersion: 1, config: { modelConfigRules: { providerModelRules } } }));
  }
};

test('install writes the full projection and registers its hooks; uninstall leaves nothing', () => {
  const { home, env } = fakeHome();
  const root = tmp('gsd-zcode-install-');
  try {
    const out = ok(['install', '--root', root], env);
    assert.match(out.stdout, /Done\./);

    assert.ok(fs.existsSync(path.join(root, 'commands/gsd-help.md')));
    assert.ok(fs.existsSync(path.join(root, 'skills/gsd-plan-phase/SKILL.md')));
    assert.ok(fs.existsSync(path.join(root, 'agents/gsd-executor.md')));
    assert.equal(fs.readdirSync(path.join(root, 'agents')).some((name) => name.endsWith('.compact.md')), false);
    assert.ok(fs.existsSync(path.join(root, 'scripts/fix-slash-commands.cjs')));
    assert.equal(fs.readFileSync(path.join(root, 'gsd-core/.gsd-runtime'), 'utf8').trim(), 'zcode');
    assert.equal(fs.readFileSync(path.join(root, 'gsd-core/VERSION'), 'utf8'), CORE_VERSION);
    assert.match(identityOf(path.join(root, 'gsd-core/bin/gsd-tools.cjs')), /"packageName":"@opengsd\/gsd-core"/);

    // Hooks live in the user's config, wherever the storage root is, and point
    // back into it: a process hook expands nothing.
    const config = readJson(configOf(home));
    assert.equal(config.hooks.enabled, true);
    assert.ok(hookScripts(config).includes(`${posix(root)}/hooks/gsd-prompt-guard.js`));
    assert.ok(hookScripts(config).includes(`${posix(root)}/hooks/gsd-path-export.js`));
    assert.equal(hookScripts(config).some((script) => /context-monitor|check-update/.test(script)), false);
    assert.equal(fs.existsSync(path.join(root, 'cli/config.json')), false, 'the host never reads a config from the storage root');

    const manifest = readJson(path.join(root, '.gsd-zcode-manifest.json'));
    assert.equal(manifest.mode, 'traditional');
    assert.equal(manifest.version, CORE_VERSION);
    assert.ok(manifest.files.length > 900);
    assert.equal(manifest.files.some((f) => f.path === configOf(home)), false,
      'the config file is shared with the user: merged and restored, never hash-tracked');

    // The one default a non-Claude runtime cannot run without: gsd-core's own
    // installer writes it too. Without it the engine pins subagents to `opus`.
    assert.deepEqual(readJson(path.join(home, '.gsd', 'defaults.json')), { resolve_model_ids: 'omit', runtime: 'zcode' });
    const resolve = (agent) => execFileSync(process.execPath, [path.join(root, 'gsd-core/bin/gsd-tools.cjs'), 'resolve-model', agent, '--raw'], { encoding: 'utf8', env, cwd: root }).trim();
    assert.equal(resolve('gsd-planner'), '', 'no model id: the subagent inherits the session model');

    ok(['uninstall', '--root', root], env);
    assert.deepEqual(fs.readdirSync(root), [], 'only the manifest and the projection were in the root');
    assert.equal(fs.existsSync(path.join(home, '.zcode')), false, 'a config file the install created goes too');
    assert.equal(fs.existsSync(path.join(home, '.gsd')), false, 'and so do the defaults it set');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('a default-root install reaches its engine from the shim and from any later block', () => {
  const { home, env } = fakeHome();
  try {
    ok(['install'], env);
    const workflow = path.join(home, '.zcode', 'gsd-core', 'workflows', 'plan-phase.md');
    const project = path.join(home, 'project');
    fs.mkdirSync(project);

    // The first block of every workflow: the engine's own shim, unmodified.
    // It resolves the engine through `$HOME/.zcode`, whichever way bash spells $HOME.
    const first = inBash([shimLineOf(workflow), 'echo "STATUS=$GSD_IDENTITY_STATUS"', 'echo "TOOLS=$GSD_TOOLS"'], { home, project });
    assert.match(first, /STATUS=ok\nTOOLS=.*\/\.zcode\/gsd-core\/bin\/gsd-tools\.cjs\n/);

    // Any later block: only the bootstrap line stands between it and the engine,
    // because ZCode gives every Bash call a fresh shell.
    const later = inBash([bootstrapLineOf(workflow), 'gsd_run runtime-identity --raw'], { home, project });
    assert.match(later, /"packageName":"@opengsd\/gsd-core"/);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('a storage root outside the home directory is pinned into the shim', () => {
  const { home, env } = fakeHome();
  const root = tmp('gsd-zcode-pinned-');
  const emptyHome = path.join(root, 'home');
  const project = path.join(root, 'project');
  try {
    ok(['install', '--root', root], env);
    fs.mkdirSync(emptyHome);
    fs.mkdirSync(project);
    // Neither $HOME nor the project holds an engine: only the pin can find it.
    const out = inBash([shimLineOf(path.join(root, 'gsd-core/workflows/plan-phase.md')), 'echo "STATUS=$GSD_IDENTITY_STATUS"', 'echo "TOOLS=$GSD_TOOLS"'], { home: emptyHome, project });
    assert.match(out, /STATUS=ok/);
    assert.match(out, new RegExp(`TOOLS=${escapeRe(posix(root))}/gsd-core/bin/gsd-tools.cjs`));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('reinstalling under the home directory changes nothing', () => {
  const { home, env } = fakeHome();
  const files = ['.zcode/commands/gsd-plan-phase.md', '.zcode/gsd-core/workflows/plan-phase.md', '.zcode/cli/config.json'];
  try {
    ok(['install'], env);
    const before = files.map((rel) => fs.readFileSync(path.join(home, rel), 'utf8'));
    ok(['install'], env);
    files.forEach((rel, i) => assert.equal(fs.readFileSync(path.join(home, rel), 'utf8'), before[i], rel));
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('a file modified since the last install stops the install before anything is written', () => {
  const { home, env } = fakeHome();
  const probe = path.join(home, '.zcode', 'commands', 'gsd-help.md');
  const untouched = path.join(home, '.zcode', 'agents', 'gsd-executor.md');
  try {
    ok(['install'], env);
    const probeBefore = fs.readFileSync(probe, 'utf8');
    const untouchedMtime = fs.statSync(untouched).mtimeMs;

    fs.writeFileSync(probe, probeBefore.replace('description:', 'description: # user edit\n# old:'));
    const refused = run(['install'], env);
    assert.equal(refused.status, 1);
    assert.match(refused.stderr, /Modified since the last install/);
    assert.match(refused.stderr, /Nothing was written/);
    assert.ok(fs.readFileSync(probe, 'utf8').includes('# user edit'));
    assert.equal(fs.statSync(untouched).mtimeMs, untouchedMtime, 'an untouched file is not rewritten');

    ok(['install', '--force'], env);
    assert.equal(fs.readFileSync(probe, 'utf8'), probeBefore);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('the config file survives install and uninstall around the GSD hooks', () => {
  const { home, env } = fakeHome();
  const root = tmp('gsd-zcode-config-');
  const configPath = configOf(home);
  const userConfig = {
    model: 'x',
    hooks: { enabled: false, events: { Stop: [{ hooks: [{ type: 'command', command: 'echo user' }] }] } },
  };
  try {
    fs.mkdirSync(path.dirname(configPath), { recursive: true });
    fs.writeFileSync(configPath, JSON.stringify(userConfig, null, 2));

    ok(['install', '--root', root], env);
    const installed = readJson(configPath);
    assert.equal(installed.model, 'x');
    assert.equal(installed.hooks.enabled, true);
    // The user's own Stop hook survives whatever GSD adds to that event; the
    // exact restore below proves no GSD entry lingers after uninstall.
    assert.ok(installed.hooks.events.Stop.some((group) =>
      (group.hooks ?? []).some((hook) => hook.command === 'echo user')));
    assert.ok(hookScripts(installed).some((script) => script === `${posix(root)}/hooks/gsd-prompt-guard.js`));

    ok(['uninstall', '--root', root], env);
    assert.deepEqual(readJson(configPath), userConfig);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('an unreadable user config refuses the install before writing anything', () => {
  const { home, env } = fakeHome();
  const root = tmp('gsd-zcode-bad-config-');
  const configPath = configOf(home);
  try {
    fs.mkdirSync(path.dirname(configPath), { recursive: true });
    fs.writeFileSync(configPath, '{ not json');

    const result = run(['install', '--root', root], env);
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /is not valid JSON/);
    assert.match(result.stderr, /Nothing was written/);

    assert.equal(fs.existsSync(configPath), true, 'the unparseable config is never clobbered');
    assert.equal(fs.readFileSync(configPath, 'utf8'), '{ not json');
    assert.equal(fs.existsSync(path.join(root, 'commands')), false, 'no projection was written');
    assert.equal(fs.existsSync(path.join(root, '.gsd-zcode-manifest.json')), false);
    assert.equal(fs.existsSync(path.join(home, '.gsd', 'defaults.json')), false, 'machine defaults stay untouched');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('uninstall without a manifest still reverts defaults this package set', () => {
  const { home, env } = fakeHome();
  const root = tmp('gsd-zcode-no-manifest-');
  try {
    // An install that set the machine defaults and then failed before writing
    // its manifest leaves exactly this state.
    cli.writeRuntimeDefaults({ homedir: home, env });
    assert.equal(fs.existsSync(path.join(home, '.gsd', 'defaults.json')), true);

    const result = run(['uninstall', '--root', root], env);
    assert.equal(result.status, 0);
    assert.match(result.stdout, /No manifest found/);
    assert.equal(fs.existsSync(path.join(home, '.gsd', 'defaults.json')), false);
    assert.equal(fs.existsSync(path.join(home, '.gsd', 'defaults-provenance.json')), false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('doctor passes on a healthy install, and names a hook whose script went missing', () => {
  const { home, env } = fakeHome();
  try {
    ok(['install'], env);
    const good = ok(['doctor'], env);
    assert.match(good.stdout, /profile "declarative-cli"/);
    assert.match(good.stdout, /Dispatch \(declared\)/);
    assert.match(good.stdout, /Dispatch \(applied by the engine registry\)/);
    assert.match(good.stdout, /Healthy\./);

    fs.rmSync(path.join(home, '.zcode', 'hooks', 'gsd-prompt-guard.js'));
    let broken = run(['doctor'], env);
    assert.equal(broken.status, 1);
    assert.match(`${broken.stdout}${broken.stderr}`, /gsd-prompt-guard\.js/);

    // Without the omit default the engine would pin subagents to Claude models.
    fs.rmSync(path.join(home, '.gsd', 'defaults.json'));
    broken = run(['doctor'], env);
    assert.equal(broken.status, 1);
    assert.match(`${broken.stdout}${broken.stderr}`, /resolve_model_ids/);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

const stubEnv = (env, root, extra = {}) => ({ ...env, ZCODE_CLI: STUB, STUB_LOG: path.join(root, 'stub.log'), ...extra });
const stubCalls = (root) => (fs.existsSync(path.join(root, 'stub.log'))
  ? fs.readFileSync(path.join(root, 'stub.log'), 'utf8').trim().split('\n').map((line) => JSON.parse(line))
  : []);

test('install --plugin stages a marketplace and drives the ZCode CLI through it', () => {
  const { home, env } = fakeHome();
  const root = tmp('gsd-zcode-plugin-');
  const stage = path.join(root, STAGE_NAME);
  const cache = path.join(root, 'cli', 'plugins', 'cache', 'gsd-zcode-local', 'gsd-zcode', PKG.version);
  try {
    ok(['install', '--plugin', '--root', root], stubEnv(env, root));

    assert.ok(fs.existsSync(path.join(stage, 'marketplace.json')));
    assert.ok(fs.existsSync(path.join(stage, 'plugins', 'gsd-zcode', '.zcode-plugin', 'plugin.json')));
    assert.deepEqual(stubCalls(root).map((call) => call.argv), [
      ['plugins', 'validate', path.join(stage, 'plugins', 'gsd-zcode')],
      ['plugins', 'marketplace', 'add', stage],
      ['plugins', 'install', PLUGIN_ID],
    ]);
    assert.ok(stubCalls(root).every((call) => call.storage === root), 'the CLI is pointed at the same storage root');
    assert.match(identityOf(path.join(cache, 'gsd-core', 'bin', 'gsd-tools.cjs')), /"packageName":"@opengsd\/gsd-core"/);
    // The plugin's engine reads the same machine-wide defaults as a traditional one.
    assert.equal(readJson(path.join(home, '.gsd', 'defaults.json')).resolve_model_ids, 'omit');

    ok(['uninstall', '--plugin', '--root', root], stubEnv(env, root));
    assert.deepEqual(stubCalls(root).slice(3).map((call) => call.argv), [
      ['plugins', 'uninstall', PLUGIN_ID, '--force'],
      ['plugins', 'marketplace', 'remove', 'gsd-zcode-local'],
    ]);
    assert.equal(fs.existsSync(stage), false);
    assert.equal(fs.existsSync(path.join(home, '.gsd')), false, 'the defaults the install set are reverted');
    // The host leaves the emptied cache and its marketplace snapshot behind.
    assert.equal(fs.existsSync(path.join(root, 'cli', 'plugins', 'cache', 'gsd-zcode-local')), false);
    assert.equal(fs.existsSync(path.join(root, 'cli', 'plugins', 'marketplaces', 'gsd-zcode-local')), false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('install --plugin honours --stage, and stops at the first CLI failure', () => {
  const { home, env } = fakeHome();
  const root = tmp('gsd-zcode-stage-');
  const stage = path.join(root, 'elsewhere', 'market');
  try {
    ok(['install', '--plugin', '--root', root, '--stage', stage], stubEnv(env, root));
    assert.ok(fs.existsSync(path.join(stage, 'marketplace.json')));
    assert.equal(stubCalls(root)[1].argv[3], stage);

    const failed = run(['install', '--plugin', '--root', root], stubEnv(env, root, { STUB_FAIL: 'validate' }));
    assert.equal(failed.status, 1);
    assert.match(failed.stderr, /stub: validate failed on request/);
    assert.deepEqual(stubCalls(root).slice(3).map((call) => call.argv[1]), ['validate']);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('install --plugin without a ZCode CLI keeps the stage and says how to finish by hand', () => {
  const empty = tmp('gsd-zcode-empty-');
  // Every probe location is pointed at an empty directory.
  const { home, env } = fakeHome({ PATH: empty, ZCODE_WINDOWS_APP_INSTALL_DIR: empty, LOCALAPPDATA: empty, ProgramFiles: empty, 'ProgramFiles(x86)': empty });
  const root = tmp('gsd-zcode-nocli-');
  try {
    const out = run(['install', '--plugin', '--root', root], env);
    assert.equal(out.status, 1);
    assert.ok(fs.existsSync(path.join(root, STAGE_NAME, 'marketplace.json')), 'the stage stays for the manual install');
    assert.match(out.stdout, /plugins marketplace add/);
    assert.match(out.stdout, new RegExp(escapeRe(path.join(root, STAGE_NAME))));
  } finally {
    for (const dir of [root, home, empty]) fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('doctor does not call the installed plugin stale over the way its path is spelled', () => {
  const { home, env } = fakeHome();
  const root = tmp('gsd-zcode-installpath-');
  const cache = path.join(root, 'cli', 'plugins', 'cache', 'gsd-zcode-local', 'gsd-zcode', PKG.version);
  const registry = path.join(root, 'cli', 'plugins', 'installed_plugins.json');
  const record = (installPath) => JSON.stringify({ version: 1, plugins: [{ id: PLUGIN_ID, installPath }] });
  try {
    ok(['install', '--plugin', '--root', root], stubEnv(env, root));

    // The host records the install in its own spelling of the path.
    fs.writeFileSync(registry, record(path.resolve(cache)));
    assert.doesNotMatch(ok(['doctor', '--root', root], env).stdout, /not this package's version/);

    const older = path.join(path.dirname(cache), '0.0.9');
    fs.mkdirSync(older);
    fs.writeFileSync(registry, record(older));
    assert.match(ok(['doctor', '--root', root], env).stdout, /not this package's version/);
  } finally {
    for (const dir of [root, home]) fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('install --plugin round-trips through the real ZCode CLI', {
  // Opt-in: slow, and it needs a ZCode install. The throwaway HOME keeps it off
  // the real one — the host files a plugin's enabled flag in ~/.zcode/cli/config.json.
  skip: process.env.GSD_ZCODE_REAL_CLI ? false : 'opt-in: GSD_ZCODE_REAL_CLI=1 (needs a ZCode install)',
}, () => {
  const { home, env } = fakeHome();
  const found = cli.resolveZcodeCli(env);
  assert.ok(found, 'no ZCode CLI found: set ZCODE_CLI or install the desktop app');
  const root = tmp('gsd-zcode-realcli-');
  const cliEnv = { ...env, ZCODE_STORAGE_DIR: root };
  const zcode = (args) => execFileSync(found.command, [...found.prefixArgs, ...args], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...cliEnv, ...(found.electron ? { ELECTRON_RUN_AS_NODE: '1' } : {}) },
  });
  try {
    ok(['install', '--plugin', '--root', root, '--provider', PROVIDER], cliEnv);
    assert.match(zcode(['plugins', 'list']), new RegExp(
      `gsd-zcode@gsd-zcode-local \\[enabled\\][\\s\\S]*?skills: ${SHIPPED_COMMANDS}, commands: \\d+, hooks: \\d+`));
    const listing = zcode(['commands', 'list']);
    // The fresh storage also carries ZCode's bundled plugins, so count only ours —
    // `plugins list` summarises the command count oddly; this registry is the oracle.
    const ours = [...listing.matchAll(/^- (\/gsd-[a-z0-9-]+)[^\n]*\n[^\n]*\n[^\n]*user\/plugin: ([^\n]+)/gm)];
    assert.equal(ours.length, SHIPPED_COMMANDS);
    assert.ok(ours.every(([, , location]) => location.includes(`${path.join('cache', 'gsd-zcode-local', 'gsd-zcode')}`)));
    assert.match(zcode(['skills', 'list']), /gsd-zcode:gsd-plan-phase/);
    assert.match(fs.readFileSync(configOf(home), 'utf8'), /gsd-zcode@gsd-zcode-local": true/);
    // The host accepted a plugin whose agents carry a pinned model.
    assert.match(fs.readFileSync(path.join(root, 'cli', 'plugins', 'cache', 'gsd-zcode-local', 'gsd-zcode', PKG.version, 'agents', 'gsd-planner.md'), 'utf8'),
      /^---\n[\s\S]*\nmodel: account:bigmodel-individual-coding-plan\/GLM-5\.4\nthoughtLevel: max\n---/);

    ok(['uninstall', '--plugin', '--root', root], cliEnv);
    assert.doesNotMatch(zcode(['plugins', 'list']), /gsd-zcode@gsd-zcode-local/);
    assert.doesNotMatch(fs.readFileSync(configOf(home), 'utf8'), /gsd-zcode@gsd-zcode-local/);
  } finally {
    for (const dir of [root, home]) fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ── Subagent models ─────────────────────────────────────────────────────────

test('a named provider pins every subagent by GSD routing tier', () => {
  const { home, env } = fakeHome();
  const root = tmp('gsd-zcode-models-');
  const agentsDir = path.join(root, 'agents');
  try {
    const out = ok(['install', '--root', root, '--provider', PROVIDER], env);

    // (The check mark carries colour codes, so it is not part of the match.)
    assert.ok(out.stdout.includes(`${PINNED_LINE} on ${PROVIDER}`), out.stdout);
    assert.deepEqual(pinnedIn(agentsDir), PINNED);
    const frontmatter = (agent) => fs.readFileSync(path.join(agentsDir, agent), 'utf8').split('\n---')[0];
    const pinnedTo = (agent) => new RegExp(
      `\\nmodel: ${escapeRe(PLAN[agent].model)}\\nthoughtLevel: ${PLAN[agent].thoughtLevel}$`);
    assert.match(frontmatter('gsd-planner.md'), pinnedTo('gsd-planner'));
    assert.match(frontmatter('gsd-plan-checker.md'), pinnedTo('gsd-plan-checker'));

    // The same plan reinstalls to the same bytes, so the manifest stays quiet.
    const before = fs.readFileSync(path.join(agentsDir, 'gsd-executor.md'), 'utf8');
    ok(['install', '--root', root, '--provider', PROVIDER], env);
    assert.equal(fs.readFileSync(path.join(agentsDir, 'gsd-executor.md'), 'utf8'), before);

    withCatalog(home);
    const doctor = ok(['doctor', '--root', root], env);
    const pinnedLine = `${Object.keys(PLAN).length} pinned — ${cli.describeModelPlan(PLAN)}, all accepted by ZCode`;
    assert.ok(doctor.stdout.includes(pinnedLine), doctor.stdout);

    ok(['uninstall', '--root', root], env);
    assert.deepEqual(fs.readdirSync(root), []);
  } finally {
    for (const dir of [root, home]) fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('without a ZCode catalog nothing is pinned, and the install says why', () => {
  const { home, env } = fakeHome();
  const root = tmp('gsd-zcode-unpinned-');
  try {
    const out = ok(['install', '--root', root], env);

    assert.match(out.stdout, /catalog was not found/);
    assert.match(out.stdout, /--provider/);
    assert.deepEqual(pinnedIn(path.join(root, 'agents')), {});
  } finally {
    for (const dir of [root, home]) fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('the catalog confirms the default plan; doctor names what it stops accepting; --no-models opts out', () => {
  const { home, env } = fakeHome();
  const root = tmp('gsd-zcode-confirmed-');
  const agentsDir = path.join(root, 'agents');
  try {
    withCatalog(home);
    const out = ok(['install', '--root', root], env);
    assert.ok(out.stdout.includes(`${PINNED_LINE} on ${PROVIDER}`), out.stdout);
    assert.deepEqual(pinnedIn(agentsDir), PINNED);
    assert.match(ok(['doctor', '--root', root], env).stdout, /Healthy\./);

    // The overlay turns Flash off after the install: ZCode would refuse 27 subagents.
    withCatalog(home, [{ providerId: PROVIDER, modelId: 'GLM-5.3-Flash', config: { enabled: false } }]);
    const stale = run(['doctor', '--root', root], env);
    assert.equal(stale.status, 1);
    assert.match(`${stale.stdout}${stale.stderr}`, /GLM-5\.3-Flash is disabled/);

    const optedOut = ok(['install', '--root', root, '--no-models'], env);
    assert.match(optedOut.stdout, /not pinned \(--no-models\)/);
    assert.deepEqual(pinnedIn(agentsDir), {});
  } finally {
    for (const dir of [root, home]) fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a provider ZCode uses as written is confirmed on its own list, GLM-5.4 included or not', () => {
  const { home, env } = fakeHome();
  const root = tmp('gsd-zcode-literal-');
  const agentsDir = path.join(root, 'agents');
  try {
    withCatalog(home);

    const out = ok(['install', '--root', root, '--provider', 'account:zai-offpeak-idle-plan'], env);

    assert.match(out.stdout, /GLM-5\.4 is not offered by this provider/);
    assert.match(out.stdout, /No subagent model was pinned/);
    assert.deepEqual(pinnedIn(agentsDir), {});
  } finally {
    for (const dir of [root, home]) fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a model the catalog refuses is not pinned', () => {
  const { home, env } = fakeHome();
  const root = tmp('gsd-zcode-refused-');
  try {
    withCatalog(home, [{ providerId: PROVIDER, modelId: 'GLM-5.3-Flash', config: { enabled: false } }]);

    const out = ok(['install', '--root', root], env);

    assert.match(out.stdout, /GLM-5\.3-Flash is disabled in ZCode's provider config/);
    assert.deepEqual(pinnedIn(path.join(root, 'agents')), {});
  } finally {
    for (const dir of [root, home]) fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('install --plugin pins the same plan into the staged plugin', () => {
  const { home, env } = fakeHome();
  const root = tmp('gsd-zcode-plugin-models-');
  try {
    const out = ok(['install', '--plugin', '--root', root, '--provider', PROVIDER], stubEnv(env, root));

    assert.ok(out.stdout.includes(PINNED_LINE), out.stdout);
    assert.deepEqual(pinnedIn(path.join(root, STAGE_NAME, 'plugins', 'gsd-zcode', 'agents')), PINNED);
  } finally {
    for (const dir of [root, home]) fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ── The instruction file ────────────────────────────────────────────────────

test('a new project writes its conventions to AGENTS.md, the file ZCode loads', () => {
  const { home, env } = fakeHome();
  const root = tmp('gsd-zcode-instruction-');
  const engine = path.join(root, 'gsd-core', 'bin', 'gsd-tools.cjs');
  /** Run an engine verb in a project directory; `--json` for the writer's verdict. */
  const query = (cwd, args, json = false) => execFileSync(process.execPath,
    [engine, 'query', ...args, ...(json ? ['--json'] : [])], { encoding: 'utf8', env, cwd }).trim();
  try {
    ok(['install', '--root', root], env);

    // The workflow asks for this runtime's file, not the one gsd-core's
    // hard-coded branches derive (.claude/CLAUDE.md, which ZCode never loads).
    assert.match(fs.readFileSync(path.join(root, 'gsd-core', 'workflows', 'new-project.md'), 'utf8'),
      /INSTRUCTION_FILE=\$\(gsd_run query project-instruction-file --runtime zcode\)/);
    assert.equal(query(root, ['project-instruction-file', '--runtime', 'zcode']), 'AGENTS.md');

    const fresh = path.join(home, 'fresh');
    fs.mkdirSync(fresh);
    assert.equal(JSON.parse(query(fresh, ['generate-claude-md', '--output', 'AGENTS.md'], true)).action, 'created');
    // A hand-written file is never overwritten: the writer skips what carries no GSD markers.
    const mine = path.join(home, 'mine');
    fs.mkdirSync(mine);
    fs.writeFileSync(path.join(mine, 'AGENTS.md'), '# My own instructions\n');
    assert.equal(JSON.parse(query(mine, ['generate-claude-md', '--output', 'AGENTS.md'], true)).action, 'skipped');
    assert.equal(fs.readFileSync(path.join(mine, 'AGENTS.md'), 'utf8'), '# My own instructions\n');
  } finally {
    for (const dir of [root, home]) fs.rmSync(dir, { recursive: true, force: true });
  }
});
