'use strict';

/**
 * gsd-zcode — EoS core module.
 *
 * Declares ZCode's host-integration axes (sourced from zcode.z.ai/en/docs/*
 * and from the installed desktop build), runs the GSD host-integration
 * handshake against the installed @opengsd/gsd-core, and exposes the
 * declarative adapter that install/uninstall consume.
 *
 * Every axis value traces to a cited ZCode source — see README § Axis provenance.
 */

const path = require('node:path');

// ZCode's nine negotiated axes. Values are the HOST's documented capability, not
// gsd-core's shipped registry entry (which still records the pre-background
// sub-agent model — see README § Declared vs. applied). Quotes are verbatim from
// zcode.z.ai/en/docs as read on 2026-12-12.
const ZCODE_AXES = Object.freeze({
  // "A plugin is just a folder: a manifest plugin.json at the root, plus
  // component directories as needed (all optional)."
  // https://zcode.z.ai/en/docs/plugin
  embeddingMode: 'declarative',
  // Commands are Markdown files, "~/.zcode/commands/<command-name>.md", and you
  // "invoke them by typing / in the input box".
  // https://zcode.z.ai/en/docs/commands
  commandSurface: 'slash-file',
  dispatch: Object.freeze({
    // "A subagent is a specialized agent that the primary Agent launches in its
    // own isolated context" — a named Markdown definition the primary Agent
    // dispatches to. https://zcode.z.ai/en/docs/subagents
    namedDispatch: true,
    // "No nesting: a subagent cannot dispatch subagents of its own."
    nested: false,
    // Nesting is forbidden but no depth figure is published, so the axis keeps
    // the fail-closed sentinel (negotiated to 0) rather than a guessed integer.
    maxDepth: 'undocumented',
    // `background` — "Allow the primary Agent to dispatch it as a background
    // task"; "Does not wait; can keep going or even finish its turn".
    background: true,
    // Tools: "'Default all permissions' inherits every tool".
    subagentToolkit: 'full',
    // ADR-1239 defines backgroundDispatch as "can a BACKGROUND subagent itself
    // dispatch?" Nesting is forbidden, so it cannot.
    backgroundDispatch: false,
    // The docs mention no worktree isolation; the sentinel fails closed to
    // `none`. (The "isolated context" above is a context, not a worktree.)
    isolation: 'undocumented',
    // "Several subagents run in parallel and are summarized together" — but no
    // capacity figure is published, so the sentinel fails closed to 1.
    maxConcurrency: 'undocumented',
  }),
  // Models are the user's provider configuration ("providerConfigRules.
  // providerRules: the providers you added or modified"), picked in the chat
  // model selector. The engine cannot drive the choice at dispatch: "Each agent
  // type's model, reasoning effort, and tools come from its definition
  // (`.zcode/agents/*.md` frontmatter)". A passive host's documented fallback is
  // exactly that — "instruction-injection / per-agent model field" — which the
  // install writes (src/models.cjs).
  // https://zcode.z.ai/en/docs/configuration, /subagents
  modelMode: 'passive',
  // Hooks fire from "hooks/hooks.json in the plugin directory" and from
  // "~/.zcode/cli/config.json", on seven named events.
  // https://zcode.z.ai/en/docs/hooks
  hookBus: 'host',
  // A desktop application over the local filesystem.
  stateIO: 'filesystem',
  // "MCP (Model Context Protocol) connects external capabilities such as file
  // systems, browsers, memory, databases, and web search to ZCode Agent"; a
  // plugin declares its servers in .mcp.json.
  // https://zcode.z.ai/en/docs/mcp-services, /plugin
  transport: 'mcp',
  // "ZCode is built on Electron 44 (Chromium 152)".
  // https://zcode.z.ai/en/docs/install
  runtime: 'electron',
  // Reasoning effort is "model / thoughtLevel — Specific model and reasoning
  // effort; thoughtLevel only applies when model is set" on a subagent, and a
  // chat-box menu choice; there is no effort flag on an invocation, and the
  // vocabulary (argv | none) cannot name either, so the sentinel stays.
  // https://zcode.z.ai/en/docs/subagents, /configuration
  effortSurface: 'undocumented',
});

let cached;

/** Resolve the installed @opengsd/gsd-core root directory. */
function resolveCoreRoot() {
  return path.dirname(require.resolve('@opengsd/gsd-core/package.json'));
}

/** Load the Host-Integration SDK from gsd-core's compiled lib. */
function loadSdk(coreRoot = resolveCoreRoot()) {
  return require(path.join(coreRoot, 'gsd-core', 'bin', 'lib', 'host-integration-sdk.cjs'));
}

/** The engine's own zcode descriptor, or null when this gsd-core predates it. */
function loadEngineDescriptor(coreRoot = resolveCoreRoot()) {
  const registry = require(path.join(coreRoot, 'gsd-core', 'bin', 'lib', 'capability-registry.cjs'));
  const entry = registry.runtimes && registry.runtimes.zcode;
  return (entry && entry.runtime) || null;
}

/** Initialise the EoS: handshake, negotiate, freeze adapters. Cached. */
function initialize() {
  if (cached) return cached;
  const coreRoot = resolveCoreRoot();
  const SDK = loadSdk(coreRoot);
  const request = SDK.buildHandshakeRequest({
    protocolVersion: SDK.PROTOCOL_VERSION,
    axes: ZCODE_AXES,
  });
  const negotiation = SDK.handleHandshakeRequest(request);
  const profile = SDK.profileOf(negotiation.effective);
  if (profile !== 'declarative-cli') {
    throw new Error(`gsd-zcode: expected declarative-cli profile, got ${JSON.stringify(profile)}`);
  }
  if (negotiation.protocolVersion < 1) {
    throw new Error(`gsd-zcode: unsupported protocol version ${JSON.stringify(negotiation.protocolVersion)}`);
  }

  cached = Object.freeze({
    SDK,
    coreRoot,
    cliPath: path.join(coreRoot, 'gsd-core', 'bin', 'gsd-tools.cjs'),
    axes: ZCODE_AXES,
    request,
    negotiation,
    profile,
    engineDescriptor: loadEngineDescriptor(coreRoot),
    adapter: SDK.createDeclarativeAdapter({ runtime: 'zcode' }),
  });
  return cached;
}

module.exports = Object.freeze({
  ZCODE_AXES,
  resolveCoreRoot,
  loadSdk,
  loadEngineDescriptor,
  initialize,
});
