'use strict';

/**
 * Unit tests for src/eos.cjs — the host-integration handshake.
 * Run with `npm test` (node --test).
 */

const test = require('node:test');
const assert = require('node:assert/strict');

const eos = require('../src/eos.cjs');

test('the EoS handshake negotiates a declarative-cli profile', () => {
  const ctx = eos.initialize();

  assert.equal(ctx.profile, 'declarative-cli');
  assert.equal(ctx.negotiation.protocolVersion, 1);
  assert.equal(ctx.axes.embeddingMode, 'declarative');
  assert.equal(ctx.axes.commandSurface, 'slash-file');
  assert.equal(ctx.axes.hookBus, 'host');
  assert.equal(ctx.axes.transport, 'mcp');
  assert.equal(ctx.axes.runtime, 'electron');
  assert.equal(ctx.axes.effortSurface, 'undocumented');
  assert.ok(ctx.engineDescriptor, 'the shipped gsd-core carries a zcode descriptor');
  assert.equal(ctx.adapter.kind, 'declarative');
  assert.equal(ctx.adapter.runtime, 'zcode');
});

test('documented dispatch values are trusted by the negotiation', () => {
  const effective = eos.initialize().negotiation.effective.dispatch;

  // zcode.z.ai/en/docs/subagents: "No nesting: a subagent cannot dispatch
  // subagents of their own" and background execution is supported.
  assert.equal(effective.namedDispatch, true);
  assert.equal(effective.nested, false);
  assert.equal(effective.backgroundDispatch, false);
  assert.equal(effective.background, true);
  assert.equal(effective.subagentToolkit, 'full');
});

test('the undocumented axes degrade closed and are the only ones warned about', () => {
  const { effective, warnings } = eos.initialize().negotiation;

  assert.equal(effective.dispatch.maxDepth, 0);
  assert.equal(effective.dispatch.maxConcurrency, 1);
  assert.equal(effective.dispatch.isolation, 'none');
  assert.equal(effective.hookBus, 'host', 'a documented non-dispatch axis survives');

  const intentional = /maxDepth|maxConcurrency|isolation|effortSurface/;
  for (const warning of warnings) {
    assert.match(warning, intentional, `an axis was rejected rather than degraded: ${warning}`);
  }
  // With no depth budget the engine runs a wave's plans inline, never nested.
  assert.equal(eos.initialize().SDK.shouldFlattenDispatch(effective.dispatch), true);
});

test('every axis is frozen against accidental edits', () => {
  const axes = eos.ZCODE_AXES;

  assert.ok(Object.isFrozen(axes));
  assert.ok(Object.isFrozen(axes.dispatch));
  assert.throws(() => { axes.commandSurface = 'slash-toml'; }, TypeError);
});
