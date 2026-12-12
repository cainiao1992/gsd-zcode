'use strict';

/**
 * Unit tests for src/models.cjs — the subagent model plan and its check
 * against ZCode's provider catalog.
 * Run with `npm test` (node --test).
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const eos = require('../src/eos.cjs');
const p = require('../src/projection.cjs');
const m = require('../src/models.cjs');

const CORE = eos.resolveCoreRoot();
const PROVIDER = 'account:bigmodel-individual-coding-plan';

/** The agents a projection ships, as the catalog names them (`gsd-planner`). */
const AGENT_NAMES = fs.readdirSync(path.join(CORE, 'agents'))
  .filter((name) => name.startsWith('gsd-') && name.endsWith('.md') && !name.endsWith('.compact.md'))
  .map((name) => name.slice(0, -'.md'.length));

/** The parts of zcode-builtin.json the confirmation reads, in the host's shape. */
const BUILTIN = {
  schemaVersion: 1,
  config: {
    providerConfigRules: {
      providerRules: [
        { providerId: 'account:zai-individual-coding-plan', config: { builtinModelIds: ['GLM-5.4', 'GLM-5.3', 'GLM-5.3-Flash'] } },
        { providerId: PROVIDER, config: { builtinModelIds: ['GLM-5.4', 'GLM-5.3', 'GLM-5.3-Flash'] } },
        { providerId: 'account:bigmodel-offpeak-idle-plan', config: { visibility: 'hidden', builtinModelIds: ['GLM-5.3-Flash'] } },
      ],
    },
    modelConfigRules: {
      modelRules: [
        { modelMatch: '.*', config: { enabled: true, optionSpecs: { reasoningLevel: { values: ['disabled', 'enabled'] } } } },
        { modelMatch: '(?:.*/)?glm[^/]*', config: { optionSpecs: { reasoningLevel: { values: ['low', 'high', 'max'] } } } },
        { modelMatch: '.*glm-5\\.4.*', config: { properties: {} } },
      ],
      builtinProviderModelRules: [
        { providerId: PROVIDER, modelId: 'GLM-5.4', config: { enabled: true } },
        { providerId: PROVIDER, modelId: 'GLM-5.3-Flash', config: { enabled: true } },
      ],
    },
  },
};

/** A provider_config.json overlay holding only exact (provider, model) rules. */
const overlay = (providerModelRules) => ({
  schemaVersion: 1,
  config: { modelConfigRules: { providerModelRules, manualProviderModelRules: [] } },
});

const selection = (modelId, thoughtLevel, providerId = PROVIDER) => ({ providerId, modelId, thoughtLevel });

test('each routing tier maps to its model and reasoning level', () => {
  const plan = m.buildAgentModelPlan({
    agentNames: ['gsd-planner', 'gsd-executor', 'gsd-plan-checker', 'gsd-agent-the-catalog-does-not-know'],
    tiers: { 'gsd-planner': 'heavy', 'gsd-executor': 'standard', 'gsd-plan-checker': 'light' },
    providerId: PROVIDER,
  });

  assert.deepEqual(plan, {
    'gsd-planner': { model: `${PROVIDER}/GLM-5.4`, thoughtLevel: 'max' },
    'gsd-executor': { model: `${PROVIDER}/GLM-5.3-Flash`, thoughtLevel: 'max' },
    'gsd-plan-checker': { model: `${PROVIDER}/GLM-5.3-Flash`, thoughtLevel: 'low' },
    // An agent the engine's catalog does not rank yet gets the middle tier.
    'gsd-agent-the-catalog-does-not-know': { model: `${PROVIDER}/GLM-5.3-Flash`, thoughtLevel: 'max' },
  });
});

test('every shipped agent is planned by the engine routing tier', () => {
  const { AGENT_DEFAULT_TIERS } = p.loadEngine(CORE).modelCatalog;

  const plan = m.buildAgentModelPlan({ agentNames: AGENT_NAMES, tiers: AGENT_DEFAULT_TIERS, providerId: PROVIDER });

  assert.deepEqual(Object.keys(plan).sort(), [...AGENT_NAMES].sort());
  for (const [agent, picked] of Object.entries(plan)) {
    assert.deepEqual(picked, {
      model: `${PROVIDER}/${m.TIER_PLAN[AGENT_DEFAULT_TIERS[agent]].modelId}`,
      thoughtLevel: m.TIER_PLAN[AGENT_DEFAULT_TIERS[agent]].thoughtLevel,
    }, agent);
  }
  assert.equal(AGENT_DEFAULT_TIERS['gsd-planner'], 'heavy');
  assert.equal(AGENT_DEFAULT_TIERS['gsd-plan-checker'], 'light');
});

test('the plan counts by model and reasoning level', () => {
  const { AGENT_DEFAULT_TIERS } = p.loadEngine(CORE).modelCatalog;

  const counts = m.countModelPlan(m.buildAgentModelPlan({ agentNames: AGENT_NAMES, tiers: AGENT_DEFAULT_TIERS, providerId: PROVIDER }));

  assert.deepEqual(counts, { 'GLM-5.4': { max: 9 }, 'GLM-5.3-Flash': { max: 13, low: 14 } });
});

test('the catalog confirms what ZCode accepts at dispatch time', () => {
  const result = m.confirmModelPlan(
    { builtin: BUILTIN, personal: null },
    [selection('GLM-5.4', 'max'), selection('GLM-5.3-Flash', 'max'), selection('GLM-5.3-Flash', 'low')],
  );

  assert.deepEqual(result, { ok: true, problems: [] });
});

test('a model the personal overlay disables is refused, and only that model', () => {
  const personal = overlay([{ providerId: PROVIDER, modelId: 'GLM-5.3-Flash', config: { enabled: false } }]);

  const result = m.confirmModelPlan({ builtin: BUILTIN, personal }, [selection('GLM-5.4', 'max'), selection('GLM-5.3-Flash', 'low')]);

  assert.equal(result.ok, false);
  assert.equal(result.problems.length, 1);
  assert.match(result.problems[0], /GLM-5\.3-Flash.*disabled/);
});

test('a reasoning level the overlay removed is refused, naming what is left', () => {
  const personal = overlay([{
    providerId: PROVIDER,
    modelId: 'GLM-5.4',
    config: { optionSpecs: { reasoningLevel: { values: ['low', 'high'] } } },
  }]);

  const result = m.confirmModelPlan({ builtin: BUILTIN, personal }, [selection('GLM-5.4', 'max'), selection('GLM-5.3-Flash', 'low')]);

  assert.equal(result.ok, false);
  assert.equal(result.problems.length, 1);
  assert.match(result.problems[0], /GLM-5\.4.*max.*low, high/);
});

test('a model no provider offers is refused', () => {
  const result = m.confirmModelPlan({ builtin: BUILTIN, personal: null }, [selection('GLM-X', 'max')]);

  assert.equal(result.ok, false);
  assert.match(result.problems[0], /GLM-X/);
});

test('a coding-plan spelling is checked against every coding-plan provider', () => {
  // At dispatch ZCode swaps such a spelling for whichever coding plan is
  // current, so an overlay rule on any of them can apply.
  const personal = overlay([{ providerId: 'account:zai-individual-coding-plan', modelId: 'GLM-5.3-Flash', config: { enabled: false } }]);

  const result = m.confirmModelPlan({ builtin: BUILTIN, personal }, [selection('GLM-5.3-Flash', 'low')]);

  assert.equal(result.ok, false);
});

test('an account provider ZCode uses as written is confirmed on its own list only', () => {
  // An off-peak plan is not swapped for anything at dispatch; its list holds
  // GLM-5.3-Flash and no GLM-5.4.
  const offpeak = 'account:bigmodel-offpeak-idle-plan';

  const refused = m.confirmModelPlan({ builtin: BUILTIN, personal: null }, [selection('GLM-5.4', 'max', offpeak)]);

  assert.equal(refused.ok, false);
  assert.match(refused.problems[0], /GLM-5\.4 is not offered by this provider/);
  assert.deepEqual(
    m.confirmModelPlan({ builtin: BUILTIN, personal: null }, [selection('GLM-5.3-Flash', 'low', offpeak)]),
    { ok: true, problems: [] },
  );
});

test('without a catalog nothing is confirmed', () => {
  const result = m.confirmModelPlan({ builtin: null, personal: null }, [selection('GLM-5.4', 'max')]);

  assert.equal(result.ok, false);
  assert.match(result.problems[0], /catalog/);
});

test('an API-key provider is confirmed through the rules that name it', () => {
  const personal = overlay([{ providerId: 'bigmodel-api', modelId: 'GLM-5.4', config: { enabled: true } }]);

  const result = m.confirmModelPlan({ builtin: BUILTIN, personal }, [selection('GLM-5.4', 'max', 'bigmodel-api')]);

  assert.deepEqual(result, { ok: true, problems: [] });
});

test('the coding-plan spelling is the default provider and the plan is frozen', () => {
  assert.equal(m.CODING_PLAN_PROVIDER_ID, PROVIDER);
  assert.ok(Object.isFrozen(m.TIER_PLAN));
});
