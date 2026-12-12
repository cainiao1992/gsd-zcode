#!/usr/bin/env node
'use strict';

/**
 * Test double for the ZCode CLI's plugin commands — see tests/install.test.cjs.
 *
 * Stands in for `zcode plugins …` so the installer's orchestration can be
 * tested without a ZCode install. Records every invocation as a JSON line in
 * $STUB_LOG and reproduces just enough of the host's behaviour, registries
 * included, because the installer decides what to run from their state:
 *   validate <pluginDir>       → exit 0 iff <pluginDir>/.zcode-plugin/plugin.json exists
 *   marketplace add <dir>      → snapshots <dir>, registers it in known_marketplaces.json
 *   install <name>@<marketplace> → copies the staged plugin into the versioned
 *                                 cache and records it in installed_plugins.json
 *   uninstall <id> --force     → drops the record and the cache version dir (the
 *                                 empty parents stay, as the real host leaves them)
 *   marketplace remove <name>  → drops the record and its plugins' records; the
 *                                 snapshot directory stays, as it does on the host
 *
 * $STUB_FAIL=<subcommand> makes that subcommand fail with a message.
 */

const fs = require('node:fs');
const path = require('node:path');

const storage = process.env.ZCODE_STORAGE_DIR;
const pluginsDir = path.join(storage ?? '', 'cli', 'plugins');
const log = (entry) => fs.appendFileSync(process.env.STUB_LOG, `${JSON.stringify(entry)}\n`);
const fail = (message) => {
  console.error(message);
  process.exit(1);
};
const readRegistry = (name) => {
  try {
    return JSON.parse(fs.readFileSync(path.join(pluginsDir, name), 'utf8'));
  } catch {
    return name === 'known_marketplaces.json' ? { version: 1, marketplaces: [] } : { version: 1, plugins: [] };
  }
};
const writeRegistry = (name, registry) => {
  fs.mkdirSync(pluginsDir, { recursive: true });
  fs.writeFileSync(path.join(pluginsDir, name), JSON.stringify(registry, null, 2));
};

const [group, subcommand, ...rest] = process.argv.slice(2);
log({ argv: process.argv.slice(2), storage });

if (process.env.STUB_FAIL === subcommand) fail(`stub: ${subcommand} failed on request`);
if (group !== 'plugins' || !storage) fail('stub: expected `plugins …` with ZCODE_STORAGE_DIR set');

if (subcommand === 'validate') {
  const manifest = path.join(rest[0], '.zcode-plugin', 'plugin.json');
  if (!fs.existsSync(manifest)) fail(`Plugin manifest is invalid: ${rest[0]}`);
  console.log(`Plugin manifest is valid: ${rest[0]}`);
} else if (subcommand === 'marketplace' && rest[0] === 'add') {
  const marketplace = JSON.parse(fs.readFileSync(path.join(rest[1], 'marketplace.json'), 'utf8'));
  fs.cpSync(rest[1], path.join(pluginsDir, 'marketplaces', marketplace.name), { recursive: true });
  const registry = readRegistry('known_marketplaces.json');
  registry.marketplaces = [...registry.marketplaces.filter((m) => m.name !== marketplace.name), { name: marketplace.name }];
  writeRegistry('known_marketplaces.json', registry);
  console.log(`Added marketplace ${marketplace.name} (${marketplace.plugins.length} plugins)`);
} else if (subcommand === 'install') {
  const [name, marketplace] = rest[0].split('@');
  const source = path.join(pluginsDir, 'marketplaces', marketplace, 'plugins', name);
  const { version } = JSON.parse(fs.readFileSync(path.join(source, '.zcode-plugin', 'plugin.json'), 'utf8'));
  const installPath = path.join(pluginsDir, 'cache', marketplace, name, version);
  fs.cpSync(source, installPath, { recursive: true });
  const registry = readRegistry('installed_plugins.json');
  registry.plugins = [...registry.plugins.filter((p) => p.id !== rest[0]), { id: rest[0], name, marketplace, version, installPath }];
  writeRegistry('installed_plugins.json', registry);
  console.log(`Installed plugin ${rest[0]} (${version}) [enabled]`);
} else if (subcommand === 'uninstall') {
  const registry = readRegistry('installed_plugins.json');
  const entry = registry.plugins.find((p) => p.id === rest[0]);
  if (!entry) fail(`Plugin not installed: ${rest[0]}`);
  fs.rmSync(entry.installPath, { recursive: true, force: true });
  registry.plugins = registry.plugins.filter((p) => p.id !== rest[0]);
  writeRegistry('installed_plugins.json', registry);
  console.log(`Uninstalled plugin ${rest[0]}`);
} else if (subcommand === 'marketplace' && rest[0] === 'remove') {
  const known = readRegistry('known_marketplaces.json');
  if (!known.marketplaces.some((m) => m.name === rest[1])) fail(`Marketplace not found: ${rest[1]}`);
  known.marketplaces = known.marketplaces.filter((m) => m.name !== rest[1]);
  writeRegistry('known_marketplaces.json', known);
  const installed = readRegistry('installed_plugins.json');
  installed.plugins = installed.plugins.filter((p) => p.marketplace !== rest[1]);
  writeRegistry('installed_plugins.json', installed);
  console.log(`Removed marketplace ${rest[1]}`);
} else {
  fail(`stub: unsupported command ${process.argv.slice(2).join(' ')}`);
}
