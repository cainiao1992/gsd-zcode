'use strict';

/**
 * gsd-zcode — subagent model plan.
 *
 * ZCode takes a subagent's model from its definition: the Agent tool carries no
 * per-call model, and a definition without `model:` inherits the session model.
 * This module says which model and reasoning level each GSD subagent is pinned
 * to, and checks the choice against the host's provider catalog — ZCode
 * validates a pinned selection only when the subagent is dispatched, and then
 * refuses to start it.
 *
 * Pure: no I/O. bin/ reads the catalog files and hands them in parsed.
 */

/**
 * Model and reasoning level per GSD routing tier (`AGENT_DEFAULT_TIERS` in
 * gsd-core's model catalog). ZCode's levels for both models are exactly
 * `low`, `high` and `max`.
 */
const TIER_PLAN = Object.freeze({
  heavy: Object.freeze({ modelId: 'GLM-5.4', thoughtLevel: 'max' }),
  standard: Object.freeze({ modelId: 'GLM-5.3-Flash', thoughtLevel: 'max' }),
  light: Object.freeze({ modelId: 'GLM-5.3-Flash', thoughtLevel: 'low' }),
});

/** The tier of an agent gsd-core's catalog does not rank. */
const DEFAULT_TIER = 'standard';

/**
 * The default provider: a coding-plan spelling. At dispatch ZCode replaces
 * such a providerId with the user's current coding plan and checks only the
 * model id against it, so the four spellings name the same thing.
 */
const CODING_PLAN_PROVIDER_ID = 'account:bigmodel-individual-coding-plan';

const CODING_PLAN = /^account:(?:zai|bigmodel)-(?:individual|team)-coding-plan$/;

/**
 * The frontmatter selection of every named agent.
 *
 * @param {{ agentNames: string[], tiers: Record<string, string>, providerId: string }} opts
 *   `agentNames` are the catalog's agent ids (`gsd-planner`), `tiers` the
 *   engine's `AGENT_DEFAULT_TIERS`
 * @returns {Record<string, { model: string, thoughtLevel: string }>}
 */
function buildAgentModelPlan({ agentNames, tiers, providerId }) {
  return Object.fromEntries(agentNames.map((agent) => {
    const tier = tiers[agent];
    const picked = Object.hasOwn(TIER_PLAN, tier) ? TIER_PLAN[tier] : TIER_PLAN[DEFAULT_TIER];
    return [agent, { model: `${providerId}/${picked.modelId}`, thoughtLevel: picked.thoughtLevel }];
  }));
}

/** The models of `TIER_PLAN`, heaviest first. */
const TIER_MODEL_ORDER = [...new Set(Object.values(TIER_PLAN).map((picked) => picked.modelId))];

/** `{ modelId: { [thoughtLevel]: count } }`: models in tier order, levels as they appear. */
function countModelPlan(plan) {
  const counts = {};
  for (const { model, thoughtLevel } of Object.values(plan)) {
    const modelId = model.slice(model.lastIndexOf('/') + 1);
    const levels = (counts[modelId] ??= {});
    levels[thoughtLevel] = (levels[thoughtLevel] ?? 0) + 1;
  }
  return Object.fromEntries(Object.entries(counts).sort(
    ([a], [b]) => TIER_MODEL_ORDER.indexOf(a) - TIER_MODEL_ORDER.indexOf(b)));
}

/**
 * The `model` and `thoughtLevel` an agent definition pins — each `''` when it
 * names none. The reverse of `stampAgentModel` (src/projection.cjs).
 */
function readAgentModel(content) {
  const lines = content.split(/\r?\n/);
  const end = lines[0]?.trim() === '---' ? lines.findIndex((line, index) => index > 0 && line.trim() === '---') : -1;
  const value = (key) => {
    const line = end < 0 ? undefined : lines.slice(1, end).find((candidate) => new RegExp(`^${key}\\s*:`).test(candidate));
    return line === undefined ? '' : line.slice(line.indexOf(':') + 1).trim().replace(/^["']|["']$/g, '');
  };
  return { model: value('model'), thoughtLevel: value('thoughtLevel') };
}

/** A catalog rule's regex, matched against the whole model id as ZCode does. */
function matchesModelId(modelMatch, modelId) {
  try {
    return new RegExp(`^(?:${modelMatch})$`, 'i').test(modelId);
  } catch {
    return false;
  }
}

/**
 * Whether an exact (provider, model) rule is about this selection. A
 * coding-plan spelling stands for whichever coding plan is current, so a rule
 * on any of them can apply; every other provider is used as written.
 */
function namesSelection(rule, providerId, modelId) {
  if (rule?.modelId !== modelId || typeof rule.providerId !== 'string') return false;
  return rule.providerId === providerId || (CODING_PLAN.test(providerId) && CODING_PLAN.test(rule.providerId));
}

const exactRules = (catalog) =>
  ['providerModelRules', 'manualProviderModelRules'].flatMap((key) => catalog?.config?.modelConfigRules?.[key] ?? []);

/**
 * Whether any provider rule offers the model under this provider id: the
 * builtin provider's own model list, or an exact rule that names the pair.
 */
function offeredBy(builtin, personal, providerId, modelId) {
  const providers = builtin.config?.providerConfigRules?.providerRules ?? [];
  if (providers.some((rule) => namesSelection({ ...rule, modelId }, providerId, modelId)
    && Array.isArray(rule?.config?.builtinModelIds) && rule.config.builtinModelIds.includes(modelId))) {
    return true;
  }
  const builtinExact = builtin.config?.modelConfigRules?.builtinProviderModelRules ?? [];
  return [...builtinExact, ...exactRules(personal)].some((rule) => namesSelection(rule, providerId, modelId));
}

/**
 * The `enabled` flag and reasoning levels left after every rule about the
 * selection has applied, in the host's order.
 */
function composedRules(builtin, personal, providerId, modelId) {
  let enabled;
  let levels = [];
  // Each field a later rule names replaces the earlier one wholesale.
  const apply = (config) => {
    if (!config || typeof config !== 'object') return;
    if (Object.hasOwn(config, 'enabled')) enabled = config.enabled;
    const values = config.optionSpecs?.reasoningLevel?.values;
    if (Array.isArray(values)) levels = values;
  };
  const modelRules = builtin.config?.modelConfigRules?.modelRules ?? [];
  for (const rule of modelRules) {
    if (typeof rule?.modelMatch === 'string' && matchesModelId(rule.modelMatch, modelId)) apply(rule.config);
  }
  const builtinExact = builtin.config?.modelConfigRules?.builtinProviderModelRules ?? [];
  for (const rule of [...builtinExact, ...exactRules(personal)]) {
    if (namesSelection(rule, providerId, modelId)) apply(rule.config);
  }
  return { enabled, levels };
}

/**
 * Check model selections against what ZCode will accept at dispatch time.
 *
 * A wrong selection is not a fallback but a refusal ("Cannot start subagent"),
 * so an install pins nothing it could not confirm here.
 *
 * @param {{ builtin: object|null, personal: object|null }} catalog parsed
 *   `zcode-builtin.json` and `provider_config.json`; either may be null
 * @param {Array<{ providerId: string, modelId: string, thoughtLevel: string }>} selections
 * @returns {{ ok: boolean, problems: string[] }}
 */
function confirmModelPlan({ builtin, personal }, selections) {
  if (!builtin || typeof builtin !== 'object') {
    return { ok: false, problems: ["ZCode's model catalog (zcode-builtin.json) was not found, so no model selection can be confirmed"] };
  }
  const problems = [];
  for (const { providerId, modelId, thoughtLevel } of selections) {
    const label = `${providerId}/${modelId}`;
    if (!offeredBy(builtin, personal, providerId, modelId)) {
      problems.push(`${label} is not offered by this provider in ZCode's catalog`);
      continue;
    }
    const { enabled, levels } = composedRules(builtin, personal, providerId, modelId);
    if (enabled === false) {
      problems.push(`${label} is disabled in ZCode's provider config`);
    } else if (enabled !== true) {
      problems.push(`${label} is not enabled in ZCode's catalog`);
    } else if (levels.length === 0) {
      problems.push(`${label} has no reasoning levels in ZCode's catalog, so thoughtLevel "${thoughtLevel}" cannot be checked`);
    } else if (!levels.includes(thoughtLevel)) {
      problems.push(`${label} does not support thoughtLevel "${thoughtLevel}" (supported: ${levels.join(', ')})`);
    }
  }
  return { ok: problems.length === 0, problems };
}

module.exports = Object.freeze({
  TIER_PLAN,
  DEFAULT_TIER,
  CODING_PLAN_PROVIDER_ID,
  buildAgentModelPlan,
  countModelPlan,
  readAgentModel,
  confirmModelPlan,
});
