'use strict';

/**
 * Golden-master parity with gsd-core's own `--zcode` installer.
 *
 * The projection's design rule is "engine first": every transform is an
 * upstream function, called in the official installer's order. These tests run
 * that installer into a throwaway HOME and hold this package to what it
 * produces — file for file, and in what the engine then resolves — so that a
 * gsd-core upgrade changing the pipeline shows up here instead of drifting.
 * Run with `npm test` (node --test).
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync, spawnSync } = require('node:child_process');

const BIN = path.join(__dirname, '..', 'bin', 'gsd-zcode.cjs');
const INSTALLER = path.join(require.resolve('@opengsd/gsd-core/package.json'), '..', 'bin', 'install.js');
const eos = require('../src/eos.cjs');
const p = require('../src/projection.cjs');
const throwawayDir = require('./helpers/throwaway.cjs');

const CORE = eos.resolveCoreRoot();
/** What both installers write; `.gsd-*` bookkeeping and the profile marker are the official installer's own. */
const SURFACE = /^(commands|agents|skills|gsd-core|scripts|hooks)\//;
const BOOTSTRAP_LINE = /^\s*GSD_TOOLS="[^"]*\/gsd-core\/bin\/gsd-tools\.cjs"; gsd_run\(\) \{ node "\$GSD_TOOLS" "\$@"; \}\r?$/;

/**
 * Files only the official installer writes, each for a stated reason. Anything
 * else it ships and this package does not is drift.
 */
const OFFICIAL_ONLY = [
  // They share their full agent's frontmatter name, and ZCode drops the bare
  // name when two definitions share it.
  /^agents\/gsd-[a-z0-9-]+\.compact\.md$/,
  // Its default profile nests each router's sub-skills; this package ships every skill flat.
  /^skills\/gsd-ns-[a-z]+\/skills\/[^/]+\/SKILL\.md$/,
  // Dev and CI scripts, copied wholesale; here only the engine's runtime closure ships.
  /^scripts\//,
];
/** Files only this package writes. */
const MINE_ONLY = [
  /^hooks\//,
  /^skills\/gsd-(?!ns-)[a-z0-9-]+\/SKILL\.md$/,
  // Required by undo-commit-selection.cjs; the official installer omits it.
  /^scripts\/release-notes\/conventional-title\.cjs$/,
];

const posix = (dir) => path.resolve(dir).split(path.sep).join('/');

/** A throwaway HOME with a clean environment: nothing here may reach the real one. */
const throwawayHome = () => {
  const home = throwawayDir('gsd-zcode-parity-');
  const env = { ...process.env, [process.platform === 'win32' ? 'USERPROFILE' : 'HOME']: home };
  for (const key of ['ZCODE_STORAGE_DIR', 'ZCODE_CLI', 'GSD_HOME', 'GSD_RUNTIME']) delete env[key];
  return { home, env, root: path.join(home, '.zcode') };
};

const walk = (dir, base = '') => fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
  const rel = `${base}${entry.name}`;
  return entry.isDirectory() ? walk(path.join(dir, entry.name), `${rel}/`) : [rel];
});

const officialInstall = ({ env, root }) => spawnSync(
  process.execPath, [INSTALLER, '--zcode', '--global', '--config-dir', root], { encoding: 'utf8', env, cwd: path.dirname(root) });

test('the projection matches the official --zcode installer file for file', () => {
  const { home, env, root } = throwawayHome();
  const installed = officialInstall({ root, env });
  assert.equal(installed.status, 0, `${installed.stdout}${installed.stderr}`);

  // The installer saw the throwaway home as $HOME; spell the prefix the same way.
  const pathPrefix = p.computePathPrefix({ coreRoot: CORE, root, homedir: () => home });
  const ours = new Map(p.withArgsNonce({ coreRoot: CORE, root, reuse: true }, () =>
    p.buildProjectionArtifacts({ coreRoot: CORE, pathPrefix }))
    .map((artifact) => [artifact.relativePath, artifact.content]));
  const strip = (content) => content.split('\n').filter((line) => !BOOTSTRAP_LINE.test(line)).join('\n');
  // The one content difference besides the bootstrap: the instruction file is
  // AGENTS.md on ZCode (src/projection.cjs, "Instruction file"), and shipped
  // hook messages name the flat /gsd- command this host registers. A model plan
  // is not part of this comparison — it is opt-in per host and pinned nowhere
  // in the official output.
  const asOurs = (rel, content) => {
    const pinned = p.pinInstructionFileRuntime({ relativePath: rel, content }).content;
    const retargeted = rel.startsWith('agents/') || p.INSTRUCTION_FILE_LABEL_PATHS.has(rel)
      ? p.retargetInstructionFile(pinned)
      : pinned;
    return rel.startsWith('hooks/') ? retargeted.replace(/\/gsd:/g, '/gsd-') : retargeted;
  };

  const identical = [];
  const differing = [];
  const officialOnly = [];
  for (const rel of walk(root).filter((file) => SURFACE.test(file)).sort()) {
    if (!ours.has(rel)) officialOnly.push(rel);
    else if (strip(ours.get(rel)) === asOurs(rel, fs.readFileSync(path.join(root, rel), 'utf8'))) identical.push(rel);
    else differing.push(rel);
  }
  const mineOnly = [...ours.keys()].filter((rel) => !fs.existsSync(path.join(root, rel)));

  // Everything but the named exceptions is the official installer's output, bootstrap aside.
  assert.ok(identical.length > 900, `identical: ${identical.length}`);
  assert.deepEqual(differing.filter((rel) => !/^skills\/gsd-ns-[a-z]+\/SKILL\.md$/.test(rel)), [],
    'only the router skills differ: the official profile rewrites them for its nested layout');
  for (const rel of officialOnly) {
    assert.ok(OFFICIAL_ONLY.some((pattern) => pattern.test(rel)), `the official installer ships ${rel}, this package does not`);
  }
  for (const rel of mineOnly) {
    assert.ok(MINE_ONLY.some((pattern) => pattern.test(rel)), `this package ships ${rel}, the official installer does not`);
  }
});

test('the engine resolves the same under both installs', () => {
  const queries = [
    // With the shared "omit" default a subagent inherits the session model; without it the engine pins Claude's opus/sonnet.
    ...['gsd-planner', 'gsd-executor', 'gsd-phase-researcher', 'gsd-plan-checker'].map((agent) => ['resolve-model', agent]),
    ['config-get', 'resolve_model_ids', '--default', 'unset'],
    ['dispatch-should-flatten'], ['dispatch-capacity'], ['dispatch-isolation'],
  ];
  const resolveEverywhere = (root, env) => {
    const engine = path.join(root, 'gsd-core', 'bin', 'gsd-tools.cjs');
    return queries.map(([verb, ...args]) => execFileSync(process.execPath, [engine, verb, ...args, '--raw'], { encoding: 'utf8', env, cwd: root }).trim());
  };

  const official = throwawayHome();
  assert.equal(officialInstall(official).status, 0);
  const ours = throwawayHome();
  const installed = spawnSync(process.execPath, [BIN, 'install'], { encoding: 'utf8', env: ours.env, cwd: ours.home });
  assert.equal(installed.status, 0, `${installed.stdout}${installed.stderr}`);

  assert.deepEqual(resolveEverywhere(ours.root, ours.env), resolveEverywhere(official.root, official.env));
  assert.equal(resolveEverywhere(ours.root, ours.env)[0], '', 'no model id for a ZCode subagent');
});
