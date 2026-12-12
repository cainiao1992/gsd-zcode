#!/usr/bin/env node
'use strict';

/**
 * gsd-zcode — EoS CLI entry point.
 *
 * Projects GSD commands + skills + agents + hooks + the engine into ZCode's
 * storage root (~/.zcode, or ZCODE_STORAGE_DIR / --root), pins each subagent
 * to a model where ZCode's own catalog confirms it, records installed files in
 * a manifest so uninstall is deterministic and updates are hash-protected, and
 * wires the host-level hooks into cli/config.json.
 * Commands: install, uninstall, descriptor, doctor. No external deps.
 *
 * Two integration modes:
 *   traditional — files land in the storage root itself
 *   plugin      — a local marketplace is staged and installed through
 *                 `zcode plugins marketplace add` + `plugins install`
 */
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const readline = require('node:readline/promises');

const { execFileSync } = require('node:child_process');

const pkg = require('../package.json');
const eos = require('../src/eos.cjs'); // initialize, resolveCoreRoot
const projection = require('../src/projection.cjs'); // buildProjectionArtifacts
const plugin = require('../src/plugin.cjs'); // buildMarketplaceArtifacts
const subagentModels = require('../src/models.cjs'); // buildAgentModelPlan, confirmModelPlan

const MANIFEST_NAME = '.gsd-zcode-manifest.json';
/** Staging directory (inside the storage root) that holds the local marketplace. */
const PLUGIN_STAGE_NAME = 'gsd-zcode-plugin';
const ZCODE_CLI_BINARIES = ['zcode'];
const CONFIG_INDENT = 2;

/**
 * ZCode's user config — the one place its non-plugin hooks are declared. The
 * host locates it by the HOME directory; it does not follow ZCODE_STORAGE_DIR,
 * so neither does this: hooks are registered here whatever the storage root.
 */
function userConfigPath(homedir = os.homedir()) {
  return path.join(homedir, projection.DIR_NAME, 'cli', 'config.json');
}

/** Build the descriptor object from the EoS context. */
function descriptorOf(ctx) {
  return {
    id: 'gsd-zcode',
    protocolVersion: ctx.negotiation.protocolVersion,
    profile: ctx.profile,
    interfacePoints: ['command', 'dispatch', 'model', 'hooks', 'state', 'artifact'],
    axes: ctx.axes,
  };
}

// ── ANSI helpers ────────────────────────────────────────────────────────────
const C = { green: '\x1b[32m', yellow: '\x1b[33m', red: '\x1b[31m', cyan: '\x1b[36m', reset: '\x1b[0m' };
const OK = `${C.green}✓${C.reset}`;
const WARN = `${C.yellow}⚠${C.reset}`;
const FAIL = `${C.red}✗${C.reset}`;

const plural = (count, noun) => `${count} ${noun}${count === 1 ? '' : 's'}`;

/** Whether two paths name one directory, whatever their separators or letter case. */
function sameDirectory(a, b) {
  const fold = (candidate) => (process.platform === 'win32' ? path.resolve(candidate).toLowerCase() : path.resolve(candidate));
  return fold(a) === fold(b);
}

// ── Argument parsing ────────────────────────────────────────────────────────

/**
 * Parse argv into { command, root, force, plugin, stage, provider, models, error }.
 * Unknown flags are ignored. A value flag (`--root`, `--stage`, `--provider`)
 * that is missing a value or would swallow the next flag is refused rather than
 * silently resolving to a value named after that flag.
 */
function parseArgs(argv) {
  let command = null;
  let root = null;
  let force = false;
  let isPlugin = false;
  let stage = null;
  let provider = null;
  let models = true;
  let error = null;
  const valueFlags = { '--root': 'root', '-r': 'root', '--stage': 'stage', '--provider': 'provider' };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const [flag, inlineValue] = a.split(/=(.*)/s);
    if (Object.hasOwn(valueFlags, flag)) {
      const value = inlineValue === undefined ? argv[++i] : inlineValue;
      if (value === undefined || (inlineValue === undefined && value.startsWith('-'))) {
        error = `${flag} expects ${flag === '--provider' ? 'a provider id' : 'a directory'}`;
      } else if (valueFlags[flag] === 'root') {
        root = value;
      } else if (valueFlags[flag] === 'stage') {
        stage = value;
      } else {
        provider = value;
      }
    } else if (a === '--force') {
      force = true;
    } else if (a === '--plugin') {
      isPlugin = true;
    } else if (a === '--no-models') {
      models = false;
    } else if (a === '--help' || a === '-h') {
      command = 'help';
    } else if (!a.startsWith('-') && command === null) {
      command = a;
    }
  }
  return { command, root, force, plugin: isPlugin, stage, provider, models, error };
}

// ── Target resolution ───────────────────────────────────────────────────────

/** Expand a leading `~` (alone or followed by a separator) to the home dir. */
function expandTilde(value, homedir = os.homedir()) {
  return value.replace(/^~(?=$|[/\\])/, homedir);
}

/**
 * Resolve the ZCode storage root: --root flag > ZCODE_STORAGE_DIR > ~/.zcode.
 * (ZCode reads no `ZCODE_CONFIG_DIR` — that name is gsd-core's guess.)
 */
function resolveRoot(rootFlag, env = process.env, homedir = os.homedir()) {
  if (rootFlag) return path.resolve(expandTilde(rootFlag, homedir));
  if (env.ZCODE_STORAGE_DIR) return path.resolve(expandTilde(env.ZCODE_STORAGE_DIR, homedir));
  return path.join(homedir, projection.DIR_NAME);
}

/** Resolve the integration mode: --plugin flag > interactive prompt (TTY) > traditional. */
async function resolveMode(pluginFlag, command) {
  if (pluginFlag) return 'plugin';
  if (process.stdin.isTTY) {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    try {
      console.log('');
      console.log(`  ${C.cyan}Select integration mode for "${command}":${C.reset}`);
      console.log(`    ${C.cyan}1${C.reset}) traditional  — files in the ZCode storage root (default)`);
      console.log(`    ${C.cyan}2${C.reset}) plugin       — a ZCode plugin from a local marketplace`);
      const answer = (await rl.question(`\n  ${C.cyan}Enter choice [1]:${C.reset} `)).trim();
      return answer === '2' || answer.toLowerCase() === 'plugin' ? 'plugin' : 'traditional';
    } finally {
      rl.close();
    }
  }
  return 'traditional';
}

// ── ZCode CLI ───────────────────────────────────────────────────────────────

const isScript = (file) => /\.(cjs|mjs|js)$/i.test(file);

/** The Windows directories a ZCode desktop install is known to live in. */
function windowsInstallDirs(env) {
  return [
    env.ZCODE_WINDOWS_APP_INSTALL_DIR,
    env.LOCALAPPDATA && path.join(env.LOCALAPPDATA, 'Programs', 'ZCode'),
    env.ProgramFiles && path.join(env.ProgramFiles, 'ZCode'),
    env['ProgramFiles(x86)'] && path.join(env['ProgramFiles(x86)'], 'ZCode'),
  ].filter(Boolean);
}

/** First `zcode` the platform launcher can start, or null when it is not on PATH. */
function findZcodeOnPath(env, platform) {
  try {
    const out = execFileSync(platform === 'win32' ? 'where' : 'which', ZCODE_CLI_BINARIES, {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      env,
    });
    // `where` prints every PATHEXT match, one per line; a bare name is not enough
    // for Node to spawn on Windows, so the first real extension wins.
    return out.split(/\r?\n/).map((line) => line.trim())
      .find((line) => (platform === 'win32' ? /\.(exe|cmd|bat|com)$/i.test(line) : line !== '')) || null;
  } catch {
    return null;
  }
}

/**
 * Locate the ZCode CLI, in probe order: $ZCODE_CLI, `zcode` on PATH, then the
 * desktop app's bundled CLI on Windows (the app binary runs it as node).
 *
 * @returns {{ command: string, prefixArgs: string[], electron: boolean, label: string } | null}
 */
function resolveZcodeCli(env = process.env, platform = process.platform) {
  if (env.ZCODE_CLI) {
    const target = path.resolve(env.ZCODE_CLI);
    if (!fs.existsSync(target)) throw new Error(`ZCODE_CLI points at a missing file: ${target}`);
    return isScript(target)
      ? { command: process.execPath, prefixArgs: [target], electron: false, label: target }
      : { command: target, prefixArgs: [], electron: false, label: target };
  }
  const onPath = findZcodeOnPath(env, platform);
  if (onPath) return { command: onPath, prefixArgs: [], electron: false, label: onPath };
  if (platform !== 'win32') return null;
  for (const dir of windowsInstallDirs(env)) {
    const app = path.join(dir, 'ZCode.exe');
    const entry = path.join(dir, 'resources', 'glm', 'zcode.cjs');
    if (fs.existsSync(app) && fs.existsSync(entry)) {
      return { command: app, prefixArgs: [entry], electron: true, label: entry };
    }
  }
  return null;
}

/** The storage root the CLI must act on, whatever --root resolved to. */
function zcodeEnv(zcode, root) {
  return { ...process.env, ZCODE_STORAGE_DIR: root, ...(zcode.electron ? { ELECTRON_RUN_AS_NODE: '1' } : {}) };
}

/**
 * Quote one argv token for cmd.exe. With `shell: true` Node joins the tokens
 * with spaces without any escaping, so a token containing spaces (an install
 * root like `C:\Users\John Doe\`) would split, and a bare `"` would break the
 * line. Inside double quotes cmd treats `""` as a literal quote.
 */
function quoteForCmd(token) {
  if (token === '') return '""';
  if (!/[\s"&()[\]{}^=;!'+,`~]/.test(token)) return token;
  return `"${token.replace(/"/g, '""')}"`;
}

/** Run a ZCode CLI subcommand against `root`, capturing output; returns { ok, output }. */
function runZcode(zcode, args, root) {
  // A `.cmd`/`.bat` shim (npm's global install on Windows) cannot be spawned
  // directly since Node's CVE-2024-27980 hardening — route it through cmd.exe.
  const viaShell = process.platform === 'win32' && /\.(cmd|bat)$/i.test(zcode.command);
  try {
    const output = execFileSync(
      viaShell ? quoteForCmd(zcode.command) : zcode.command,
      [...zcode.prefixArgs, ...args].map((token) => (viaShell ? quoteForCmd(token) : token)),
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], shell: viaShell, env: zcodeEnv(zcode, root) },
    );
    return { ok: true, output };
  } catch (err) {
    const output = `${err.stdout || ''}${err.stderr || ''}` || String(err.message || err);
    return { ok: false, output };
  }
}

// ── Crypto + IO helpers ─────────────────────────────────────────────────────

/** SHA-256 hex of a UTF-8 string. */
function sha256(content) {
  return crypto.createHash('sha256').update(content, 'utf8').digest('hex');
}

/** Atomic write: temp sibling + rename (crash-safe on POSIX/NTFS). Makes dirs. */
function atomicWrite(filePath, content) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, content, 'utf8');
  fs.renameSync(tmp, filePath);
}

/** Write a projected artifact, applying the executable bit where the host execs it. */
function writeArtifact(target, artifact) {
  atomicWrite(target, artifact.content);
  if (projection.isExecutableArtifact(artifact.relativePath)) {
    try {
      fs.chmodSync(target, 0o755);
    } catch {
      // Windows has no chmod bits; the interpreter is invoked explicitly.
    }
  }
}

const posixPath = (p) => p.replace(/\\/g, '/');

// ── Manifest helpers ────────────────────────────────────────────────────────

/**
 * Read the manifest { files: [{ path, sha256 }], ...meta }, or null if absent.
 * A present-but-corrupted manifest throws: treating it as absent would
 * silently disable the user-modified file protection.
 */
function readManifest(root) {
  const manifestPath = path.join(root, MANIFEST_NAME);
  let raw;
  try {
    raw = fs.readFileSync(manifestPath, 'utf8');
  } catch (err) {
    if (err.code !== 'ENOENT') throw err;
    return null;
  }
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || !Array.isArray(parsed.files)) return { files: [] };
    return { ...parsed, files: parsed.files.filter((f) => f && typeof f.path === 'string') };
  } catch (err) {
    throw new Error(`${manifestPath} is not valid JSON: ${err.message}`);
  }
}

/** Write manifest atomically. */
function writeManifest(root, entries, meta = {}) {
  const body = { runtime: projection.RUNTIME, packageVersion: pkg.version, ...meta, files: entries };
  atomicWrite(path.join(root, MANIFEST_NAME), `${JSON.stringify(body, null, CONFIG_INDENT)}\n`);
}

/**
 * Remove directories left empty after a removal. Each path given is either a
 * deleted file (its own directory chain is checked) or a directory that was
 * just removed; every ancestor strictly under `root` is rmdir'd bottom-up.
 * Non-empty dirs (user files remain) are skipped.
 */
function pruneEmptyDirs(root, paths) {
  const candidates = new Set();
  const rootPrefix = root + path.sep;
  for (const removed of paths) {
    let dir = fs.existsSync(removed) ? removed : path.dirname(removed);
    while (dir !== root && dir.startsWith(rootPrefix)) {
      candidates.add(dir);
      const parent = path.dirname(dir);
      if (parent === dir) break; // fs root guard
      dir = parent;
    }
  }
  const sorted = [...candidates].sort((a, b) => b.length - a.length);
  let pruned = 0;
  for (const dir of sorted) {
    try {
      fs.rmdirSync(dir);
      pruned++;
    } catch (err) {
      if (err.code !== 'ENOTEMPTY' && err.code !== 'ENOENT') throw err;
    }
  }
  return pruned;
}

// ── User config hooks ───────────────────────────────────────────────────────

/**
 * Read and parse a config file, or {} if absent. A present-but-corrupted file
 * throws: callers must never clobber a config they could not parse.
 */
function readConfig(configPath) {
  let raw;
  try {
    raw = fs.readFileSync(configPath, 'utf8');
  } catch (err) {
    if (err.code !== 'ENOENT') throw err;
    return {};
  }
  try {
    return JSON.parse(raw);
  } catch (err) {
    throw new Error(`${configPath} is not valid JSON: ${err.message}`);
  }
}

/** The script a hook entry runs: argv[0] for a process hook, the command otherwise. */
const hookScript = (hook) => (Array.isArray(hook.args) ? hook.args[0] : hook.command);
const hookKey = (hook) => JSON.stringify([hook.type ?? '', hook.command ?? '', hook.args ?? []]);

/**
 * Strip every hook entry that runs a GSD script under `root` (`<root>/hooks/
 * gsd-*`), leaving user-authored hooks — even in the same matcher group —
 * untouched. `hooks.enabled` is not this function's to touch: uninstall
 * restores it from what the manifest recorded.
 */
function stripGsdHooks(config, root) {
  if (!config.hooks?.events) return { config, removed: 0 };
  const prefix = `${posixPath(root)}/hooks/gsd-`;
  let removed = 0;
  const events = config.hooks.events;
  for (const event of Object.keys(events)) {
    if (!Array.isArray(events[event])) continue;
    events[event] = events[event]
      .map((group) => {
        const remaining = (group.hooks || []).filter((hook) => {
          const script = hookScript(hook);
          const managed = typeof script === 'string' && posixPath(script).startsWith(prefix);
          if (managed) removed++;
          return !managed;
        });
        return remaining.length > 0 ? { ...group, hooks: remaining } : null;
      })
      .filter(Boolean);
    if (events[event].length === 0) delete events[event];
  }
  return { config, removed };
}

/**
 * Merge GSD hooks into the config's `hooks.events`, preserving user hooks.
 * Entries join the group with their event+matcher; an entry already present
 * there is not duplicated.
 */
function mergeHooksIntoConfig(config, gsdHooks) {
  const hooks = config.hooks || {};
  const events = hooks.events || {};
  for (const [event, groups] of Object.entries(gsdHooks)) {
    events[event] = events[event] || [];
    for (const group of groups) {
      const matcher = group.matcher || '';
      const existing = events[event].find((g) => (g.matcher || '') === matcher);
      if (!existing) {
        events[event].push(structuredClone(group));
        continue;
      }
      const present = new Set((existing.hooks || []).map(hookKey));
      existing.hooks = [...(existing.hooks || []), ...group.hooks.filter((hook) => !present.has(hookKey(hook)))];
    }
  }
  // ZCode runs no config hook unless `enabled` is true.
  config.hooks = { ...hooks, enabled: true, events };
  return config;
}

/** Put `hooks.enabled` back to what it was before the install; drop an emptied `hooks`. */
function restoreHooksEnabled(config, enabledWas) {
  if (!config.hooks) return config;
  if (enabledWas === undefined || enabledWas === null) delete config.hooks.enabled;
  else config.hooks.enabled = enabledWas;
  if (Object.keys(config.hooks.events || {}).length === 0) delete config.hooks.events;
  if (Object.keys(config.hooks).length === 0) delete config.hooks;
  return config;
}

/**
 * Rewrite the user config's hooks for an install into `root`: strip GSD-owned
 * entries under that root, then merge the freshly projected ones. Returns what
 * uninstall needs to put the file back — including which file it was.
 */
function wireHooks(configPath, root, gsdHooks) {
  const config = readConfig(configPath);
  const record = {
    config: configPath,
    existed: fs.existsSync(configPath),
    enabledWas: config.hooks && Object.hasOwn(config.hooks, 'enabled') ? config.hooks.enabled === true : null,
  };
  const { removed } = stripGsdHooks(config, root);
  const merged = mergeHooksIntoConfig(config, gsdHooks);
  atomicWrite(configPath, `${JSON.stringify(merged, null, CONFIG_INDENT)}\n`);
  if (removed > 0) console.log(`${OK} Replaced ${plural(removed, 'stale GSD hook entry')} in ${configPath}`);
  return { record, eventCount: Object.keys(gsdHooks).length };
}

/** Undo wireHooks: remove this root's GSD entries and restore the enabled flag. */
function unwireHooks(configPath, root, record) {
  if (!fs.existsSync(configPath)) return 0;
  let config;
  try {
    config = readConfig(configPath);
  } catch (err) {
    console.log(`${WARN} ${err.message}`);
    console.log('    Left it untouched — remove the GSD hook entries manually.');
    return 0;
  }
  const { config: cleaned, removed } = stripGsdHooks(config, root);
  restoreHooksEnabled(cleaned, record.enabledWas);
  if (!record.existed && Object.keys(cleaned).length === 0) {
    fs.rmSync(configPath);
    // <home>/.zcode/cli/config.json: a file we created takes its empty directories with it.
    pruneEmptyDirs(path.resolve(configPath, '..', '..', '..'), [configPath]);
  } else {
    atomicWrite(configPath, `${JSON.stringify(cleaned, null, CONFIG_INDENT)}\n`);
  }
  return removed;
}

// ── GSD's machine-wide defaults ─────────────────────────────────────────────

const GSD_DIR_NAME = '.gsd';
const DEFAULTS_FILE_NAME = 'defaults.json';
/** gsd-core's own sidecar: which install set which key, and who still needs it (#5335). */
const DEFAULTS_PROVENANCE_FILE_NAME = 'defaults-provenance.json';
/**
 * How this package signs the sidecar. Deliberately not `zcode`: the official
 * `--zcode` installer signs as `zcode`, and neither uninstaller may revert a
 * default the other install still needs.
 */
const DEFAULTS_OWNER = 'gsd-zcode';

/** GSD's machine-wide config, read by every runtime and project: $GSD_HOME/.gsd, else ~/.gsd. */
function gsdDefaultsPath(homedir = os.homedir(), env = process.env) {
  return path.join(env.GSD_HOME || homedir, GSD_DIR_NAME, DEFAULTS_FILE_NAME);
}

/** A JSON object read from disk; unreadable, absent or non-object counts as empty. */
function readJsonObject(file) {
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

/**
 * Set the two defaults a non-Claude runtime cannot run without in GSD's
 * machine-wide ~/.gsd/defaults.json, with gsd-core's own installer's rules:
 *   - `resolve_model_ids: "omit"` — without it the engine falls through to
 *     Claude's tier aliases and pins ZCode subagents to `opus`/`sonnet`. An
 *     explicit `true` opt-in is the user's and stays.
 *   - `runtime` — only when unset, so another runtime's choice is kept.
 * Returns the keys it set; a sidecar records them for revertRuntimeDefaults.
 */
function writeRuntimeDefaults({ env = process.env, homedir = os.homedir(), runtime = projection.RUNTIME } = {}) {
  const defaultsPath = gsdDefaultsPath(homedir, env);
  const gsdDir = path.dirname(defaultsPath);
  fs.mkdirSync(gsdDir, { recursive: true });
  const defaults = readJsonObject(defaultsPath);
  const setNow = {};
  // Three-valued: false/absent → aliases; true → full IDs; "omit" → none.
  if (defaults.resolve_model_ids !== true && defaults.resolve_model_ids !== 'omit') {
    defaults.resolve_model_ids = 'omit';
    setNow.resolve_model_ids = true;
  }
  if (defaults.runtime === undefined || defaults.runtime === null || defaults.runtime === '') {
    defaults.runtime = runtime;
    setNow.runtime = true;
  }
  if (Object.keys(setNow).length > 0) atomicWrite(defaultsPath, `${JSON.stringify(defaults, null, CONFIG_INDENT)}\n`);

  const provenancePath = path.join(gsdDir, DEFAULTS_PROVENANCE_FILE_NAME);
  const provenance = readJsonObject(provenancePath);
  provenance.version ??= 1;
  const keys = provenance.keys && typeof provenance.keys === 'object' ? provenance.keys : {};
  provenance.keys = keys;
  for (const key of ['resolve_model_ids', 'runtime']) {
    const entry = setNow[key] ? { setValue: defaults[key], runtimes: [] } : keys[key];
    if (!entry) continue;
    keys[key] = entry;
    // A default this install only found is one it now relies on too.
    if (Array.isArray(entry.runtimes) && !entry.runtimes.includes(DEFAULTS_OWNER)) entry.runtimes.push(DEFAULTS_OWNER);
  }
  atomicWrite(provenancePath, `${JSON.stringify(provenance, null, CONFIG_INDENT)}\n`);
  return setNow;
}

/**
 * Undo writeRuntimeDefaults. A key goes only when no other install still needs
 * it and it still holds the value this one wrote — never a user's edit.
 * @returns {string[]} the keys removed
 */
function revertRuntimeDefaults({ env = process.env, homedir = os.homedir() } = {}) {
  const defaultsPath = gsdDefaultsPath(homedir, env);
  const gsdDir = path.dirname(defaultsPath);
  const provenancePath = path.join(gsdDir, DEFAULTS_PROVENANCE_FILE_NAME);
  if (!fs.existsSync(provenancePath)) return [];
  const provenance = readJsonObject(provenancePath);
  const keys = provenance.keys && typeof provenance.keys === 'object' ? provenance.keys : {};
  const defaults = fs.existsSync(defaultsPath) ? readJsonObject(defaultsPath) : null;
  const reverted = [];
  for (const [key, entry] of Object.entries(keys)) {
    if (!entry || !Array.isArray(entry.runtimes)) {
      delete keys[key];
      continue;
    }
    entry.runtimes = entry.runtimes.filter((owner) => owner !== DEFAULTS_OWNER);
    if (entry.runtimes.length > 0) continue;
    if (defaults && defaults[key] === entry.setValue) {
      delete defaults[key];
      reverted.push(key);
    }
    delete keys[key];
  }
  if (reverted.length > 0) {
    if (Object.keys(defaults).length === 0) fs.rmSync(defaultsPath, { force: true });
    else atomicWrite(defaultsPath, `${JSON.stringify(defaults, null, CONFIG_INDENT)}\n`);
  }
  if (Object.keys(keys).length === 0) fs.rmSync(provenancePath, { force: true });
  else atomicWrite(provenancePath, `${JSON.stringify(provenance, null, CONFIG_INDENT)}\n`);
  try {
    fs.rmdirSync(gsdDir); // only when no other GSD state lives there
  } catch {
    // Non-empty: something else owns it.
  }
  return reverted;
}

/** Report the defaults an install just set, the way gsd-core's installer does. */
function reportRuntimeDefaults(setNow) {
  for (const key of Object.keys(setNow)) {
    console.log(`${OK} Set ${key}: ${JSON.stringify(readJsonObject(gsdDefaultsPath())[key])} in ${gsdDefaultsPath()}`);
  }
}

// ── ZCode's model catalog ───────────────────────────────────────────────────

const CATALOG_FILE_NAME = 'zcode-builtin.json';
const PERSONAL_PROVIDER_CONFIG_NAME = 'provider_config.json';

/** The newest `zcode-builtin.json` under a directory, wherever the app nested it. */
function newestCatalogUnder(dir) {
  let newest = null;
  const walk = (at) => {
    for (const entry of fs.readdirSync(at, { withFileTypes: true })) {
      const full = path.join(at, entry.name);
      if (entry.isDirectory()) {
        walk(full);
      } else if (entry.name === CATALOG_FILE_NAME) {
        const mtime = fs.statSync(full).mtimeMs;
        if (newest === null || mtime > newest.mtime) newest = { full, mtime };
      }
    }
  };
  try {
    walk(dir);
  } catch (err) {
    if (err.code !== 'ENOENT') throw err;
  }
  return newest === null ? null : newest.full;
}

/**
 * ZCode's model catalog as its dispatcher reads it: the builtin
 * `zcode-builtin.json` — the copy the desktop app refreshed from the CDN — and
 * the user's `provider_config.json` overlay. Either may be absent (null).
 *
 * Both follow the home directory, like the user config does, never the storage
 * root. Only identifiers are read from them; neither file holds a credential.
 */
function readHostModelCatalog({ homedir = os.homedir() } = {}) {
  const v2 = path.join(homedir, projection.DIR_NAME, 'v2');
  const personalPath = path.join(v2, PERSONAL_PROVIDER_CONFIG_NAME);
  const builtinPath = newestCatalogUnder(path.join(v2, 'runtime', 'provider'));
  return {
    builtin: builtinPath === null ? null : readJsonObject(builtinPath),
    personal: fs.existsSync(personalPath) ? readJsonObject(personalPath) : null,
  };
}

/** The distinct (provider, model, level) a plan pins, as the catalog check takes them. */
function selectionsOf(plan) {
  const seen = new Set();
  const selections = [];
  for (const { model, thoughtLevel } of Object.values(plan)) {
    const slash = model.indexOf('/');
    const selection = { providerId: model.slice(0, slash), modelId: model.slice(slash + 1), thoughtLevel };
    const key = JSON.stringify(selection);
    if (!seen.has(key)) {
      seen.add(key);
      selections.push(selection);
    }
  }
  return selections;
}

/**
 * The subagent model plan an install pins — or none, with the reason.
 *
 * ZCode checks a pinned selection only when the subagent is dispatched, and
 * then refuses to start it, so nothing is pinned that the host's catalog has
 * not confirmed. A provider named with `--provider` is the one exception: with
 * no catalog to check it against, it is pinned and warned about.
 *
 * @param {{ coreRoot: string, provider?: string|null, pinModels?: boolean, homedir?: string }} opts
 * @returns {{ plan: object|null, providerId: string|null, notes: string[] }}
 */
function resolveAgentModels({ coreRoot, provider, pinModels = true, homedir = os.homedir() } = {}) {
  if (!pinModels) return { plan: null, providerId: null, notes: [] };
  const catalog = readHostModelCatalog({ homedir });
  // The provider the user already picked as their default stands in for the
  // coding-plan spelling, so an API-key setup needs no flag.
  const defaultProviderId = catalog.personal?.config?.defaultModelSelection?.providerId;
  const providerId = provider
    || (typeof defaultProviderId === 'string' && defaultProviderId !== '' ? defaultProviderId : subagentModels.CODING_PLAN_PROVIDER_ID);
  const plan = subagentModels.buildAgentModelPlan({
    agentNames: projection.agentIds(coreRoot),
    tiers: projection.loadEngine(coreRoot).modelCatalog.AGENT_DEFAULT_TIERS,
    providerId,
  });

  if (catalog.builtin === null) {
    if (provider) {
      return { plan, providerId, notes: [`ZCode's model catalog was not found under ${path.join(homedir, projection.DIR_NAME, 'v2')}: ${providerId} could not be checked against it.`] };
    }
    return {
      plan: null,
      providerId,
      notes: [
        `ZCode's model catalog was not found under ${path.join(homedir, projection.DIR_NAME, 'v2')}: no subagent model can be confirmed, so none was pinned.`,
        'Start ZCode once so it writes the catalog, or name the provider to pin anyway (--provider <providerId>).',
      ],
    };
  }
  const confirmed = subagentModels.confirmModelPlan(catalog, selectionsOf(plan));
  if (confirmed.ok) return { plan, providerId, notes: [] };
  return {
    plan: null,
    providerId,
    notes: [...confirmed.problems, 'No subagent model was pinned: every subagent inherits the session model.'],
  };
}

/** "9 on GLM-5.4 (max), 27 on GLM-5.3-Flash (13 max, 14 low)". */
function describeModelPlan(plan) {
  return Object.entries(subagentModels.countModelPlan(plan)).map(([modelId, levels]) => {
    const entries = Object.entries(levels);
    const byLevel = entries.map(([level, count]) => (entries.length > 1 ? `${count} ${level}` : level)).join(', ');
    return `${entries.reduce((total, [, count]) => total + count, 0)} on ${modelId} (${byLevel})`;
  }).join(', ');
}

/**
 * Say what an install pinned, or — as warnings — why it pinned nothing.
 * `prefix` names the subject; `doctor` uses it for what an install would pin.
 */
function reportAgentModels({ plan, providerId, notes }, prefix = 'Subagent models') {
  for (const note of notes) console.log(`${WARN} ${note}`);
  if (plan) console.log(`${OK} ${prefix}: ${describeModelPlan(plan)} on ${providerId}`);
  else if (notes.length === 0) console.log(`${OK} ${prefix}: not pinned (--no-models)`);
}

/**
 * What an install pinned, re-checked against the catalog as it is now: a
 * selection ZCode has since stopped offering stops that subagent from starting.
 *
 * @returns {{ lines: string[], failed: boolean }}
 */
function inspectAgentModels(agentDir, { homedir = os.homedir() } = {}) {
  const definitions = fs.existsSync(agentDir) ? fs.readdirSync(agentDir) : [];
  const pinned = definitions
    .filter((name) => name.startsWith('gsd-') && name.endsWith('.md'))
    .map((name) => subagentModels.readAgentModel(fs.readFileSync(path.join(agentDir, name), 'utf8')))
    .filter(({ model }) => model !== '');
  if (pinned.length === 0) {
    return { lines: [`${OK} Subagent models: none pinned — every subagent inherits the session model`], failed: false };
  }
  const plan = Object.fromEntries(pinned.map((selection, index) => [String(index), selection]));
  const summary = `${pinned.length} pinned — ${describeModelPlan(plan)}`;
  const catalog = readHostModelCatalog({ homedir });
  if (catalog.builtin === null) {
    return { lines: [`${WARN} Subagent models: ${summary}; ZCode's catalog was not found, so they could not be re-checked`], failed: false };
  }
  const confirmed = subagentModels.confirmModelPlan(catalog, selectionsOf(plan));
  if (confirmed.ok) {
    return { lines: [`${OK} Subagent models: ${summary}, all accepted by ZCode`], failed: false };
  }
  return {
    lines: [
      `${FAIL} Subagent models: ${summary}`,
      ...confirmed.problems.map((problem) => `${FAIL} ${problem}`),
      `${FAIL} ZCode would refuse these subagents at dispatch. Re-run install, or pass --no-models.`,
    ],
    failed: true,
  };
}

// ── Commands ────────────────────────────────────────────────────────────────

/**
 * install — handshake, project, hash-check, atomic-write, manifest, hooks.
 * Refuses to write anything when a tracked file was modified without --force.
 */
function cmdInstall({ root, force, provider, models }) {
  console.log(`${C.cyan}gsd-zcode install${C.reset} → ${root}`);

  const ctx = eos.initialize();
  const desc = descriptorOf(ctx);
  console.log(`${OK} Handshake: protocol v${desc.protocolVersion}, profile "${desc.profile}" (core: ${ctx.coreRoot})`);

  const coreRoot = ctx.coreRoot;
  const pinned = resolveAgentModels({ coreRoot, provider, pinModels: models });
  reportAgentModels(pinned);
  const reuse = projection.shouldReuseArgsNonce(root);
  const artifacts = projection.withArgsNonce({ coreRoot, root, reuse }, () =>
    projection.buildProjectionArtifacts({
      coreRoot,
      pathPrefix: projection.computePathPrefix({ coreRoot, root }),
      agentModels: pinned.plan,
    }));

  let prev = null;
  try {
    prev = readManifest(root);
  } catch (err) {
    if (!force) {
      console.error(`${FAIL} ${err.message}`);
      console.error('    Change protection needs a readable manifest. Re-run with --force to reinstall anyway.');
      return 1;
    }
    console.log(`${WARN} ${err.message}`);
    console.log(`${WARN} Proceeding without change protection (--force).`);
  }
  const prevHash = prev ? new Map(prev.files.map((f) => [f.path, f.sha256])) : new Map();

  // Pass 1 — detect user edits before touching the tree, so a refusal writes nothing.
  const conflicts = [];
  for (const art of artifacts) {
    const target = path.join(root, art.relativePath);
    const oldHash = prevHash.get(target);
    if (oldHash === undefined || !fs.existsSync(target)) continue;
    if (sha256(fs.readFileSync(target, 'utf8')) !== oldHash) conflicts.push(art.relativePath);
  }
  if (conflicts.length > 0 && !force) {
    for (const rel of conflicts) console.error(`${FAIL} Modified since the last install: ${rel}`);
    console.error(`    Refusing to overwrite ${plural(conflicts.length, 'file')}. Nothing was written.`);
    console.error('    Re-run with --force to clobber the edits.');
    return 1;
  }
  for (const rel of conflicts) console.log(`${WARN} Clobbering user-modified file (--force): ${rel}`);

  // Read the user config before writing anything: an unparseable file must
  // stop the install here, not after the projection has landed. The shared
  // defaults are set only past this refusal point too, so a refused install
  // leaves the machine exactly as it found it.
  try {
    readConfig(userConfigPath());
  } catch (err) {
    console.error(`${FAIL} ${err.message}`);
    console.error('    Refusing to install with an unreadable user config. Nothing was written.');
    return 1;
  }
  reportRuntimeDefaults(writeRuntimeDefaults());

  // A process hook expands nothing, so its script path is the root's real one.
  const { hooks: gsdHooks, unregistered } = projection.buildHooksConfig({ coreRoot, hookRoot: posixPath(root) });

  // Pass 2 — write the projection.
  const entries = [];
  const produced = new Set();
  for (const art of artifacts) {
    const target = path.join(root, art.relativePath);
    writeArtifact(target, art);
    entries.push({ path: target, sha256: sha256(art.content) });
    produced.add(target);
  }

  // Pass 3 — drop files a previous version tracked that this one no longer ships.
  let removedStale = 0;
  for (const [target, oldHash] of prevHash) {
    if (produced.has(target) || !fs.existsSync(target)) continue;
    try {
      if (sha256(fs.readFileSync(target, 'utf8')) !== oldHash) {
        console.log(`${WARN} Keeping user-modified stale file: ${path.relative(root, target)}`);
        continue;
      }
      fs.unlinkSync(target);
      removedStale++;
    } catch (err) {
      if (err.code !== 'ENOENT') throw err;
    }
  }

  const count = (prefix, flatOnly = false) => artifacts.filter((a) => (flatOnly
    ? new RegExp(`^${prefix}[^/]+$`).test(a.relativePath)
    : a.relativePath.startsWith(prefix))).length;
  console.log(`${OK} Projected ${plural(count('commands/'), 'command')}, ${count('skills/')} skills, ${count('agents/')} agents`);
  console.log(`${OK} Bundled ${plural(count('hooks/', true), 'hook script')} + ${count('hooks/lib/')} lib helpers, ${count('scripts/')} package scripts`);
  console.log(`${OK} Bundled gsd-core engine (${count('gsd-core/')} files, runtime marker "${projection.RUNTIME_MARKER_VALUE}")`);

  const wired = wireHooks(userConfigPath(), root, gsdHooks);
  writeManifest(root, entries, {
    mode: 'traditional',
    version: projection.readPackageVersion({ coreRoot }),
    hooks: wired.record,
  });
  console.log(`${OK} Manifest written (${plural(entries.length, 'file')}${removedStale ? `, ${removedStale} stale removed` : ''})`);

  if (wired.eventCount > 0) {
    console.log(`${OK} Wired ${plural(wired.eventCount, 'hook event')} into ${wired.record.config}`);
  } else {
    console.log(`${WARN} No hooks registered (engine hook tables are empty?)`);
  }
  for (const item of unregistered) console.log(`${WARN} Hook not registered: ${item.file} — ${item.reason}`);

  console.log(`${OK} Done. Start a new ZCode task to pick up the commands.`);
  return 0;
}

/** uninstall — delete every tracked file (missing is fine), prune, unwire hooks. */
function cmdUninstall({ root }) {
  console.log(`${C.cyan}gsd-zcode uninstall${C.reset} → ${root}`);
  let manifest;
  try {
    manifest = readManifest(root);
  } catch (err) {
    console.error(`${FAIL} ${err.message}`);
    console.error('    Fix or delete the manifest manually, then re-run uninstall.');
    return 1;
  }
  if (!manifest || manifest.files.length === 0) {
    console.log(`${WARN} No manifest found — nothing to uninstall.`);
    // Safe even here: the provenance sidecar gate means this only removes keys
    // this package recorded setting, and only while no other surface needs them.
    revertDefaultsIfLastSurface(root);
    return 0;
  }
  let removed = 0;
  for (const entry of manifest.files) {
    try {
      fs.unlinkSync(entry.path);
      removed++;
    } catch (err) {
      if (err.code !== 'ENOENT') throw err;
    }
  }
  try {
    fs.unlinkSync(path.join(root, MANIFEST_NAME));
  } catch (err) {
    if (err.code !== 'ENOENT') throw err;
  }
  console.log(`${OK} Removed ${plural(removed, 'file')} + manifest.`);

  const pruned = pruneEmptyDirs(root, manifest.files.map((f) => f.path));
  if (pruned > 0) console.log(`${OK} Pruned ${plural(pruned, 'empty directory', 'ies')}.`);

  if (manifest.hooks) {
    const hookCount = unwireHooks(manifest.hooks.config, root, manifest.hooks);
    if (hookCount > 0) console.log(`${OK} Removed ${plural(hookCount, 'GSD hook entry')} from ${manifest.hooks.config}`);
  }
  revertDefaultsIfLastSurface(root);
  return 0;
}

/** The machine-wide defaults go back only once no gsd-zcode surface here still reads them. */
function revertDefaultsIfLastSurface(root) {
  if (installedSurfaces(root).length > 0) return;
  const reverted = revertRuntimeDefaults();
  if (reverted.length > 0) console.log(`${OK} Reverted ${reverted.join(', ')} in ${gsdDefaultsPath()} (set by this install)`);
}

// ── Plugin mode ─────────────────────────────────────────────────────────────

/** The staged marketplace root for this storage root, unless --stage named one. */
function pluginStageDir(root, stage) {
  return path.resolve(stage || path.join(root, PLUGIN_STAGE_NAME));
}

/** The plugin id ZCode registers (`plugin@marketplace`). */
const pluginId = () => `${plugin.PLUGIN_NAME}@${plugin.MARKETPLACE_NAME}`;

/** Read a JSON registry under <root>/cli/plugins, or null when absent or broken. */
function readPluginRegistry(root, name) {
  try {
    return JSON.parse(fs.readFileSync(path.join(root, 'cli', 'plugins', name), 'utf8'));
  } catch {
    return null;
  }
}

/** True when our plugin has an install record in this storage root. */
function isPluginInstalled(root) {
  return (readPluginRegistry(root, 'installed_plugins.json')?.plugins || [])
    .some((entry) => entry.id === pluginId());
}

/** True when our local marketplace is registered in this storage root. */
function isMarketplaceRegistered(root) {
  return (readPluginRegistry(root, 'known_marketplaces.json')?.marketplaces || [])
    .some((marketplace) => marketplace.name === plugin.MARKETPLACE_NAME);
}

/** The surfaces of this package that are live in a storage root, in probe order. */
function installedSurfaces(root) {
  const surfaces = [];
  if (fs.existsSync(path.join(root, MANIFEST_NAME))) surfaces.push('traditional');
  if (isPluginInstalled(root)) surfaces.push('plugin');
  return surfaces;
}

/** Other installed plugins that put a `/gsd-*` surface on the same host. */
function otherGsdPlugins(root) {
  return (readPluginRegistry(root, 'installed_plugins.json')?.plugins || [])
    .map((entry) => entry.id)
    .filter((id) => typeof id === 'string' && id.startsWith('gsd-') && id !== pluginId());
}

/** install --plugin — stage a local marketplace, then install it through the ZCode CLI. */
function cmdInstallPlugin({ root, stage: stageFlag, provider, models }) {
  console.log(`${C.cyan}gsd-zcode install --plugin${C.reset} → ${root}`);

  const ctx = eos.initialize();
  const desc = descriptorOf(ctx);
  console.log(`${OK} Handshake: protocol v${desc.protocolVersion}, profile "${desc.profile}" (core: ${ctx.coreRoot})`);

  const pinned = resolveAgentModels({ coreRoot: ctx.coreRoot, provider, pinModels: models });
  reportAgentModels(pinned);
  const stage = pluginStageDir(root, stageFlag);
  const artifacts = plugin.buildMarketplaceArtifacts({ coreRoot: ctx.coreRoot, root, version: pkg.version, agentModels: pinned.plan });
  const problems = plugin.findPluginTreeProblems(artifacts);
  if (problems.length > 0) {
    for (const problem of problems) console.error(`${FAIL} ${problem}`);
    console.error('    The generated plugin tree would be refused or partly ignored by ZCode. Nothing was staged.');
    return 1;
  }

  // Replace the stage whole: write beside it, then swap it in.
  const staging = `${stage}.tmp-${process.pid}`;
  fs.rmSync(staging, { recursive: true, force: true });
  for (const art of artifacts) writeArtifact(path.join(staging, art.relativePath), art);
  fs.rmSync(stage, { recursive: true, force: true });
  fs.renameSync(staging, stage);
  const count = (part) => artifacts.filter((a) => a.relativePath.includes(part)).length;
  console.log(
    `${OK} Staged plugin: ${plural(count('/commands/'), 'command')}, ${count('/skills/')} skills, ` +
    `${count('/agents/')} agents, ${count('/gsd-core/')} engine files → ${stage}`,
  );

  let zcode;
  try {
    zcode = resolveZcodeCli();
  } catch (err) {
    console.error(`${FAIL} ${err.message}`);
    return 1;
  }
  if (!zcode) {
    console.error(`${FAIL} No ZCode CLI found (tried: $ZCODE_CLI, \`zcode\` on PATH, the desktop app's bundled CLI).`);
    console.log('The marketplace is staged and ready. Finish in the app:');
    console.log('  1. 插件市场 / Plugin Marketplace → 添加 / Add → 添加插件市场 / Add Plugin Marketplace, paste:');
    console.log(`       ${stage}`);
    console.log(`  2. 个人 / Personal → ${plugin.MARKETPLACE_NAME} → ${plugin.PLUGIN_NAME} → 安装 / Install`);
    console.log('Or with a ZCode CLI:');
    console.log(`       zcode plugins marketplace add ${stage}`);
    console.log(`       zcode plugins install ${pluginId()}`);
    return 1;
  }

  // validate fails before anything is registered; add is idempotent and
  // re-snapshots the stage; install re-materializes the cache from it.
  const validated = runZcode(zcode, ['plugins', 'validate', path.join(stage, plugin.PLUGIN_SOURCE_SUBDIR)], root);
  if (!validated.ok) {
    console.error(`${FAIL} ZCode rejected the staged plugin:`);
    console.error(validated.output.trim());
    return 1;
  }
  console.log(`${OK} Manifest validated by ZCode`);

  // Same version, new content: the host only refreshes a snapshot through add.
  const added = runZcode(zcode, ['plugins', 'marketplace', 'add', stage], root);
  if (!added.ok) {
    console.error(`${FAIL} Could not register the local marketplace:`);
    console.error(added.output.trim());
    return 1;
  }
  const installed = runZcode(zcode, ['plugins', 'install', pluginId()], root);
  if (!installed.ok) {
    console.error(`${FAIL} Could not install the plugin:`);
    console.error(installed.output.trim());
    return 1;
  }

  // Every content path was baked to this cache root; another materialization
  // path would leave them dangling, so assert it before claiming success.
  const cacheRoot = plugin.pluginCacheRoot(root, pkg.version);
  if (fs.existsSync(path.join(cacheRoot, 'gsd-core', 'bin', 'gsd-tools.cjs'))) {
    console.log(`${OK} Plugin cache: ${cacheRoot}`);
  } else {
    console.log(`${WARN} Plugin cache not found at ${cacheRoot} — baked content paths may not resolve.`);
    console.log(`    Check \`zcode plugins list\` for the real install path, then re-run install --plugin.`);
  }
  const { unregistered } = projection.buildHooksConfig({ coreRoot: ctx.coreRoot, hookRoot: plugin.PLUGIN_ROOT_VARIABLE });
  for (const item of unregistered) console.log(`${WARN} Hook not registered: ${item.file} — ${item.reason}`);

  // The plugin install succeeded; only now touch shared machine state.
  reportRuntimeDefaults(writeRuntimeDefaults());
  console.log(`${OK} Plugin installed (marketplace: ${plugin.MARKETPLACE_NAME}, version: ${pkg.version})`);
  console.log(`${OK} Done. Start a new ZCode task to pick up the commands.`);
  return 0;
}

/** uninstall --plugin — drop the plugin and its marketplace, then the leftovers the host keeps. */
function cmdUninstallPlugin({ root, stage: stageFlag }) {
  console.log(`${C.cyan}gsd-zcode uninstall --plugin${C.reset} → ${root}`);

  // Only the commands that have something to undo: on a fresh storage root
  // they can only fail.
  let zcode = null;
  try {
    zcode = resolveZcodeCli();
  } catch (err) {
    console.error(`${FAIL} ${err.message}`);
    return 1;
  }
  let removed = false;
  if (zcode && isPluginInstalled(root)) {
    const result = runZcode(zcode, ['plugins', 'uninstall', pluginId(), '--force'], root);
    removed = result.ok;
    if (!result.ok) {
      console.error(`${FAIL} Could not uninstall the plugin:`);
      console.error(result.output.trim());
      return 1;
    }
  }
  if (zcode && isMarketplaceRegistered(root)) {
    const result = runZcode(zcode, ['plugins', 'marketplace', 'remove', plugin.MARKETPLACE_NAME], root);
    if (result.ok) removed = true;
    else if (!/not found/i.test(result.output)) {
      console.error(`${FAIL} Could not remove the marketplace:`);
      console.error(result.output.trim());
      return 1;
    }
  }
  // The host leaves the emptied cache and its marketplace snapshot behind.
  const pluginsDir = path.join(root, 'cli', 'plugins');
  const stage = pluginStageDir(root, stageFlag);
  const leftovers = [
    stage,
    path.join(pluginsDir, 'cache', plugin.MARKETPLACE_NAME),
    path.join(pluginsDir, 'marketplaces', plugin.MARKETPLACE_NAME),
  ];
  for (const dir of leftovers) fs.rmSync(dir, { recursive: true, force: true });
  pruneEmptyDirs(root, leftovers);
  revertDefaultsIfLastSurface(root);

  if (removed) console.log(`${OK} Plugin uninstalled; marketplace, staged files and cache removed.`);
  else console.log(`${WARN} Neither "${plugin.MARKETPLACE_NAME}" nor ${pluginId()} is registered here — staged files removed.`);
  return 0;
}

// ── descriptor / doctor ─────────────────────────────────────────────────────

/** descriptor — print the EoS descriptor as JSON. */
function cmdDescriptor() {
  process.stdout.write(`${JSON.stringify(descriptorOf(eos.initialize()), null, CONFIG_INDENT)}\n`);
  return 0;
}

/** The engine's verdict on a dispatch declaration: effective axes, and whether waves run inline. */
function negotiateDispatch(ctx, axes) {
  const { effective, warnings } = ctx.SDK.negotiateHostCapabilities(axes);
  return { dispatch: effective.dispatch, flattened: ctx.SDK.shouldFlattenDispatch(effective.dispatch), warnings };
}

/**
 * What the ENGINE applies at dispatch time: its own registry entry for this
 * runtime, negotiated by the engine's own rules rather than re-derived here.
 */
function appliedDispatch(ctx) {
  const declared = ctx.engineDescriptor?.hostIntegration;
  return declared ? negotiateDispatch(ctx, declared) : null;
}

/** Lines for a traditional install: missing files, hooks that cannot fire. */
function inspectTraditional(root, coreRoot, configPath) {
  const lines = [];
  let failed = false;
  const manifest = readManifest(root);
  const modified = [];
  const missing = [];
  for (const entry of manifest.files) {
    if (!fs.existsSync(entry.path)) missing.push(path.relative(root, entry.path));
    else if (sha256(fs.readFileSync(entry.path, 'utf8')) !== entry.sha256) modified.push(path.relative(root, entry.path));
  }
  for (const rel of modified) lines.push(`${WARN} Modified since the last install: ${rel} (a reinstall needs --force)`);
  for (const rel of missing) {
    lines.push(`${FAIL} Missing since the last install: ${rel}`);
    failed = true;
  }
  lines.push(`${OK} Manifest: ${plural(manifest.files.length - missing.length, 'file')} intact${modified.length ? `, ${modified.length} modified` : ''}${missing.length ? `, ${missing.length} missing` : ''}`);

  // ZCode runs no config hook unless enabled is true, and a process hook
  // expands nothing: its script, and a runner given as a path, have to exist.
  let config;
  try {
    config = readConfig(configPath);
  } catch (err) {
    lines.push(`${FAIL} ${err.message}`);
    return { lines, failed: true };
  }
  const events = config.hooks?.events || {};
  const shipped = new Set(projection.discoverHookScripts({ coreRoot }).scripts);
  let registered = 0;
  for (const [event, groups] of Object.entries(events)) {
    for (const group of Array.isArray(groups) ? groups : []) {
      for (const hook of Array.isArray(group?.hooks) ? group.hooks : []) {
        const script = hookScript(hook);
        if (typeof script !== 'string' || !posixPath(script).startsWith(`${posixPath(root)}/hooks/`)) continue;
        registered++;
        const file = posixPath(script).slice(posixPath(root).length + 1);
        if (!fs.existsSync(path.join(root, file))) {
          lines.push(`${FAIL} Dangling hook: ${event} → ${file} is registered but not installed`);
          failed = true;
        } else if (!shipped.has(file.slice('hooks/'.length))) {
          lines.push(`${WARN} Stale hook: ${event} → ${file} is no longer shipped by this gsd-core`);
        }
        if (/[\\/]/.test(hook.command) && !fs.existsSync(hook.command)) {
          lines.push(`${WARN} Stale runner: ${event} → ${file} starts ${hook.command}, which no longer exists. Re-run install.`);
        }
      }
    }
  }
  if (registered === 0) {
    lines.push(`${FAIL} No GSD hook is registered in ${configPath}`);
    failed = true;
  } else if (config.hooks.enabled !== true) {
    lines.push(`${FAIL} ${configPath}: hooks.enabled is not true — ZCode runs none of the ${plural(registered, 'GSD hook')}`);
    failed = true;
  } else {
    lines.push(`${OK} Hooks: ${plural(registered, 'entry')} registered and enabled in ${configPath}`);
  }
  return { lines, failed };
}

/** Lines for an installed plugin: cache present, hooks resolvable, not disabled. */
function inspectPlugin(root) {
  const lines = [];
  let failed = false;
  const cacheRoot = plugin.pluginCacheRoot(root, pkg.version);
  if (!fs.existsSync(path.join(cacheRoot, 'gsd-core', 'bin', 'gsd-tools.cjs'))) {
    lines.push(`${FAIL} Plugin cache missing at ${cacheRoot} — every baked engine path dangles. Re-run install --plugin.`);
    return { lines, failed: true };
  }
  lines.push(`${OK} Plugin cache: ${cacheRoot}`);

  let hooks;
  try {
    hooks = JSON.parse(fs.readFileSync(path.join(cacheRoot, plugin.HOOKS_CONFIG_RELATIVE_PATH), 'utf8')).hooks;
  } catch {
    hooks = null;
  }
  if (!hooks) {
    lines.push(`${FAIL} ${plugin.HOOKS_CONFIG_RELATIVE_PATH} is missing or not valid JSON`);
    failed = true;
  } else {
    let count = 0;
    for (const groups of Object.values(hooks)) {
      for (const group of groups) {
        for (const hook of group.hooks || []) {
          count++;
          for (const arg of hook.args || []) {
            const script = arg.replace(`${plugin.PLUGIN_ROOT_VARIABLE}/`, '');
            if (arg !== script && !fs.existsSync(path.join(cacheRoot, script))) {
              lines.push(`${FAIL} Dangling hook: ${script} is registered but not in the plugin cache`);
              failed = true;
            }
          }
        }
      }
    }
    lines.push(`${OK} Hooks: ${plural(count, 'entry')} in the plugin's ${plugin.HOOKS_CONFIG_RELATIVE_PATH}`);
  }

  const enabled = readPluginRegistry(root, 'installed_plugins.json')?.plugins?.find((entry) => entry.id === pluginId());
  if (enabled && fs.existsSync(enabled.installPath) && !sameDirectory(enabled.installPath, cacheRoot)) {
    lines.push(`${WARN} Plugin is installed at ${enabled.installPath}, not this package's version ${pkg.version}. Re-run install --plugin.`);
  }
  return { lines, failed };
}

/** One line for the default that keeps Claude model ids out of ZCode subagents. */
function inspectRuntimeDefaults() {
  const value = readJsonObject(gsdDefaultsPath()).resolve_model_ids;
  if (value === 'omit') return { lines: [`${OK} Defaults: resolve_model_ids is "omit" in ${gsdDefaultsPath()}`], failed: false };
  if (value === true) {
    return { lines: [`${WARN} Defaults: resolve_model_ids is true in ${gsdDefaultsPath()} — the user's choice; ZCode subagents will be pinned to model ids it cannot resolve`], failed: false };
  }
  return {
    lines: [`${FAIL} Defaults: resolve_model_ids is not "omit" in ${gsdDefaultsPath()} — the engine hands ZCode subagents Claude's opus/sonnet. Re-run install.`],
    failed: true,
  };
}

/** doctor — handshake, declared-vs-applied dispatch, projection and install integrity. */
function cmdDoctor({ root }) {
  console.log(`${C.cyan}gsd-zcode doctor${C.reset} → ${root}`);
  let coreRoot;
  try {
    coreRoot = eos.resolveCoreRoot();
  } catch (err) {
    console.error(`${FAIL} gsd-core not found: ${err.message}`);
    console.error('    Install @opengsd/gsd-core first.');
    return 1;
  }
  console.log(`${OK} gsd-core present: ${coreRoot} (${projection.readPackageVersion({ coreRoot })})`);

  let ctx;
  try {
    ctx = eos.initialize();
  } catch (err) {
    console.error(`${FAIL} Handshake failed: ${err.message}`);
    return 1;
  }
  const proto = ctx.negotiation.protocolVersion;
  if (proto < 1) {
    console.error(`${FAIL} Protocol version ${proto} < 1 — upgrade gsd-core.`);
    return 1;
  }
  console.log(`${OK} Protocol v${proto}, profile "${ctx.profile}"`);

  if (!ctx.engineDescriptor) {
    console.error(`${FAIL} The installed gsd-core has no "zcode" runtime descriptor — upgrade it.`);
    return 1;
  }

  // Declared (this EoS) vs applied (the engine's own registry entry, negotiated
  // by the engine) — the split is deliberate, and only the differing axes are
  // worth a line.
  const declared = negotiateDispatch(ctx, ctx.axes);
  console.log(
    `${OK} Dispatch (declared): ${declared.dispatch.namedDispatch ? 'named' : 'unnamed'}, depth ${declared.dispatch.maxDepth}, ` +
    `nested ${declared.dispatch.nested ? 'on' : 'off'}, background ${declared.dispatch.background ? 'on' : 'off'}, ` +
    `isolation ${declared.dispatch.isolation}, concurrency ${declared.dispatch.maxConcurrency}`,
  );
  for (const warning of declared.warnings) console.log(`${WARN} ${warning}`);
  const applied = appliedDispatch(ctx);
  if (applied) {
    console.log(
      `${OK} Dispatch (applied by the engine registry): depth ${applied.dispatch.maxDepth}, ` +
      `nested ${applied.dispatch.nested ? 'on' : 'off'}, background ${applied.dispatch.background ? 'on' : 'off'}, ` +
      `isolation ${applied.dispatch.isolation}, concurrency ${applied.dispatch.maxConcurrency}`,
    );
    for (const axis of Object.keys(declared.dispatch)) {
      if (declared.dispatch[axis] !== applied.dispatch[axis]) {
        console.log(`${WARN} Axis "${axis}": ZCode documents ${JSON.stringify(declared.dispatch[axis])}, but gsd-core's registry entry still applies ${JSON.stringify(applied.dispatch[axis])}.`);
      }
    }
    if (declared.flattened) {
      console.log(`${OK} Waves run inline: ZCode allows a subagent no subagents of its own (depth ${declared.dispatch.maxDepth}).`);
    }
  }

  // Projection integrity: every hook an install would register must resolve to
  // a file the projection actually ships.
  const produced = new Set(projection.buildHookArtifacts({ coreRoot }).map((a) => a.relativePath));
  const { hooks: hookConfig, unregistered } = projection.buildHooksConfig({ coreRoot, hookRoot: '/' });
  const dangling = [];
  let hookCount = 0;
  for (const [event, groups] of Object.entries(hookConfig)) {
    for (const group of groups) {
      for (const hook of group.hooks || []) {
        hookCount++;
        const file = `hooks/${hook.args[0].split('/').pop()}`;
        if (!produced.has(file)) dangling.push(`${event} → ${file}`);
      }
    }
  }
  if (dangling.length > 0) {
    for (const item of dangling) console.error(`${FAIL} Dangling hook: ${item}`);
    console.error('    The hook tables reference scripts the projection did not emit. This is a bug in src/projection.cjs.');
    return 1;
  }

  // Upstream visibility: which hooks ship and which are left out, and why.
  const { skipped } = projection.discoverHookScripts({ coreRoot });
  for (const item of skipped) console.log(`${WARN} Skipped hook ${item.file}: ${item.reason}`);
  for (const item of unregistered) console.log(`${WARN} Hook cannot register here: ${item.file} — ${item.reason}`);
  console.log(`${OK} Hook discovery: ${plural(hookCount, 'hook')} registered on this machine, ${skipped.length} skipped from the engine hook tables`);

  for (const other of otherGsdPlugins(root)) {
    console.log(`${WARN} Another GSD plugin is installed here: ${other}. It registers the same /gsd-* surface.`);
  }

  // The installed state, per surface. Nothing installed is not a failure: the
  // package itself is healthy, and `doctor` runs on CI without an install.
  let failed = false;
  const surfaces = installedSurfaces(root);
  if (surfaces.length === 0) {
    console.log(`${OK} Not installed in ${root} — package checks only. Run: gsd-zcode install [--plugin]`);
    // What an install here would pin, against the catalog as it is now.
    reportAgentModels(resolveAgentModels({ coreRoot }), 'Subagent models an install would pin');
  }
  if (surfaces.includes('traditional')) {
    console.log(`${OK} Traditional install: ${root}`);
    // Hooks are inspected in the file the install recorded, which is the one
    // it wired — not wherever HOME points today.
    const state = inspectTraditional(root, coreRoot, readManifest(root).hooks?.config ?? userConfigPath());
    for (const line of state.lines) console.log(line);
    failed = failed || state.failed;
  }
  if (surfaces.includes('plugin')) {
    const state = inspectPlugin(root);
    for (const line of state.lines) console.log(line);
    failed = failed || state.failed;
  }
  if (surfaces.length > 1) {
    console.log(`${WARN} Both integration modes are installed: every /gsd-* command is registered twice. Uninstall one.`);
  }
  for (const [surface, agentDir] of [
    ['traditional', path.join(root, 'agents')],
    ['plugin', path.join(plugin.pluginCacheRoot(root, pkg.version), 'agents')],
  ]) {
    if (!surfaces.includes(surface)) continue;
    const models = inspectAgentModels(agentDir);
    for (const line of models.lines) console.log(line);
    failed = failed || models.failed;
  }
  if (surfaces.length > 0) {
    const lines = inspectRuntimeDefaults();
    for (const line of lines.lines) console.log(line);
    failed = failed || lines.failed;
  }

  if (failed) {
    console.log(`${FAIL} Unhealthy.`);
    return 1;
  }
  console.log(`${OK} Healthy.`);
  return 0;
}

// ── Usage + dispatch ────────────────────────────────────────────────────────

function printUsage() {
  console.log(`gsd-zcode — GSD integration for ZCode (Z.ai).

Usage:
  gsd-zcode install [--plugin] [--root <dir>] [--stage <dir>] [--force]
                    [--provider <providerId>] [--no-models]
  gsd-zcode uninstall [--plugin] [--root <dir>] [--stage <dir>]
  gsd-zcode descriptor
  gsd-zcode doctor [--root <dir>]

Options:
  --plugin         Install as a ZCode plugin through a local marketplace.
  --root <dir>     ZCode storage root. Skips the interactive prompt.
  --stage <dir>    Where plugin mode builds its marketplace
                   (default: <root>/${PLUGIN_STAGE_NAME}).
  --force          Overwrite files modified since the last install (traditional only).
  --provider <id>  ZCode provider id the subagent models are pinned under.
                   Without it they are pinned only when ZCode's own model
                   catalog confirms them; with it they are pinned even when
                   that catalog cannot be found.
  --no-models      Leave every subagent on the session model.

Environment:
  ZCODE_STORAGE_DIR   Overrides the storage root (default: ~/.zcode).
  ZCODE_CLI           Path to the ZCode CLI. Without it, \`zcode\` on PATH is
                      used, then the desktop app's bundled CLI on Windows.`);
}

/** Entry point: parse argv, dispatch, exit with the command's code. */
async function main() {
  const { command, root, force, plugin: pluginFlag, stage, provider, models, error } = parseArgs(process.argv.slice(2));
  if (error) {
    console.error(`${FAIL} ${error}`);
    return 2;
  }
  switch (command) {
    case 'install':
    case 'uninstall': {
      const mode = await resolveMode(pluginFlag, command);
      const resolvedRoot = resolveRoot(root);
      if (mode === 'plugin') {
        return command === 'install'
          ? cmdInstallPlugin({ root: resolvedRoot, stage, provider, models })
          : cmdUninstallPlugin({ root: resolvedRoot, stage });
      }
      return command === 'install'
        ? cmdInstall({ root: resolvedRoot, force, provider, models })
        : cmdUninstall({ root: resolvedRoot });
    }
    case 'descriptor': return cmdDescriptor();
    case 'doctor': return cmdDoctor({ root: resolveRoot(root) });
    case 'help': printUsage(); return 0;
    default:
      printUsage();
      return command === null ? 0 : 2;
  }
}

if (require.main === module) {
  main()
    .then((code) => process.exit(typeof code === 'number' ? code : 0))
    .catch((err) => {
      console.error(`${FAIL} ${err && err.stack ? err.stack : err}`);
      process.exit(1);
    });
}

module.exports = {
  MANIFEST_NAME,
  userConfigPath,
  parseArgs,
  expandTilde,
  resolveRoot,
  resolveMode,
  resolveZcodeCli,
  quoteForCmd,
  sha256,
  atomicWrite,
  writeArtifact,
  readManifest,
  writeManifest,
  pruneEmptyDirs,
  readConfig,
  gsdDefaultsPath,
  writeRuntimeDefaults,
  revertRuntimeDefaults,
  stripGsdHooks,
  mergeHooksIntoConfig,
  restoreHooksEnabled,
  wireHooks,
  unwireHooks,
  readHostModelCatalog,
  resolveAgentModels,
  describeModelPlan,
  inspectAgentModels,
  appliedDispatch,
  installedSurfaces,
  otherGsdPlugins,
  pluginStageDir,
  pluginId,
  main,
};
