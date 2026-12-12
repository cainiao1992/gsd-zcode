'use strict';

/**
 * Unit tests for the `gsd_run` bootstrap injection in src/projection.cjs.
 * Run with `npm test` (node --test).
 */

const test = require('node:test');
const assert = require('node:assert/strict');

const p = require('../src/projection.cjs');

const ENGINE = '$HOME/.zcode';
const BOOT = `GSD_TOOLS="${ENGINE}/gsd-core/bin/gsd-tools.cjs"; gsd_run() { node "$GSD_TOOLS" "$@"; }`;

test('a block that calls gsd_run bare gets the bootstrap as its first body line', () => {
  const source = ['```bash', 'INIT=$(gsd_run query init.quick)', 'echo "$INIT"', '```'].join('\n');

  const out = p.bootstrapGsdRun(source, ENGINE);

  assert.equal(out, ['```bash', BOOT, 'INIT=$(gsd_run query init.quick)', 'echo "$INIT"', '```'].join('\n'));
});

test('a block that carries the engine shim already defines gsd_run and is left alone', () => {
  const source = ['```bash', '_GSD_SHIM_NAME="gsd-tools.cjs"; gsd_run() { node "$GSD_TOOLS" "$@"; }', 'X=$(gsd_run state)', '```'].join('\n');

  assert.equal(p.bootstrapGsdRun(source, ENGINE), source);
});

test('blocks and prose without a gsd_run call are byte-identical', () => {
  const source = [
    'Run `gsd_run query commit` afterwards.',
    '',
    '```bash',
    'echo "no engine call here"',
    '```',
    '',
    '```bash',
    '```',
  ].join('\n');

  assert.equal(p.bootstrapGsdRun(source, ENGINE), source);
});

test('only the bare word gsd_run counts as a call', () => {
  const source = ['```bash', 'my_gsd_run x; gsd_run_foo; _gsd_run', '```'].join('\n');

  assert.equal(p.bootstrapGsdRun(source, ENGINE), source);
});

test('an indented fence inside a list gets an equally indented bootstrap', () => {
  const source = ['- step one', '', '  ```bash', '  gsd_run state', '  ```'].join('\n');

  const out = p.bootstrapGsdRun(source, ENGINE);

  assert.equal(out, ['- step one', '', '  ```bash', `  ${BOOT}`, '  gsd_run state', '  ```'].join('\n'));
});

test('non-shell fences are never touched, even when they mention gsd_run', () => {
  const source = [
    '```json',
    '{ "command": "gsd_run state" }',
    '```',
    '',
    '```markdown',
    '```bash',
    'gsd_run state',
    '```',
    '```',
  ].join('\n');

  assert.equal(p.bootstrapGsdRun(source, ENGINE), source);
});

test('an untagged fence that calls gsd_run is treated as shell', () => {
  const source = ['```', 'gsd_run state', '```'].join('\n');

  const out = p.bootstrapGsdRun(source, ENGINE);

  assert.equal(out, ['```', BOOT, 'gsd_run state', '```'].join('\n'));
});

test('every qualifying block in a document is bootstrapped, in place', () => {
  const source = ['```bash', 'A=$(gsd_run state)', '```', '', 'text', '', '```sh', 'gsd_run progress 1', '```'].join('\n');

  const out = p.bootstrapGsdRun(source, ENGINE);

  assert.equal(out, ['```bash', BOOT, 'A=$(gsd_run state)', '```', '', 'text', '', '```sh', BOOT, 'gsd_run progress 1', '```'].join('\n'));
});

test('a longer fence keeps inner short fences as body, and CRLF survives', () => {
  const crlf = ['```bash\r\n', 'gsd_run state\r\n', '```'].join('');
  assert.equal(p.bootstrapGsdRun(crlf, ENGINE), ['```bash\r\n', `${BOOT}\r\n`, 'gsd_run state\r\n', '```'].join(''));

  const outer = ['````markdown', '```bash', 'gsd_run state', '```', '````'].join('\n');
  // The outer fence is markdown: neither it nor the inner example is executed as-is.
  assert.equal(p.bootstrapGsdRun(outer, ENGINE), outer);
});

test('the transform is idempotent and tolerates a trailing slash on the engine dir', () => {
  const once = p.bootstrapGsdRun(['```bash', 'gsd_run state', '```'].join('\n'), `${ENGINE}/`);

  assert.equal(p.bootstrapGsdRun(once, ENGINE), once);
  assert.ok(once.includes(BOOT));
});
