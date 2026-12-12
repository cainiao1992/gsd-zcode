# AGENTS.md — gsd-zcode

Guidance for any AI coding agent working in this repo. Read this before editing.

## What this is

`gsd-zcode` is a GSD **Embeddable Orchestration System (EoS)** package. It is not an application — it is a thin CLI that projects GSD's source commands, skills, agents, hooks and engine (from the installed `@opengsd/gsd-core`) into ZCode, in two modes: traditional files in the storage root, or a ZCode plugin from a local marketplace.

ZCode is a Claude-Code-shaped host with differences that matter: `~/.zcode/{commands,agents,skills}`, hooks in `~/.zcode/cli/config.json` or a plugin's `hooks/hooks.json`, a `.zcode-plugin/plugin.json` manifest, and a Bash tool whose shell state does not survive between calls.

Five source files, all CommonJS (`.cjs`), zero runtime dependencies beyond `@opengsd/gsd-core`, Node 24+.

## Layout

```
bin/gsd-zcode.cjs   — CLI entry point: install / uninstall / descriptor / doctor, manifest, config and defaults surgery, the model plan's host check, plugin orchestration
src/eos.cjs         — host-integration handshake; declares ZCode's 9 axes, loads the gsd-core SDK
src/projection.cjs  — reads gsd-core commands/agents/hooks/engine, calls upstream transforms, emits { relativePath, content } artifacts
src/models.cjs      — the subagent model plan, and its check against ZCode's provider catalog
src/plugin.cjs      — the plugin tree and its local marketplace; reuses the projection for everything else
tests/              — node --test: unit tests, end-to-end round-trips in throwaway HOMEs, parity with the official installer
.github/workflows/  — CI (lint + test + doctor), tag release, daily gsd-core upgrade with the same gates
node_modules/@opengsd/gsd-core/ — the source the projection reads; never edit, it's a dependency
```

## Commands

```bash
npm run lint                                   # node --check on every source file — run before every commit
npm test                                       # node --test
node bin/gsd-zcode.cjs doctor                  # handshake + declared-vs-applied + install integrity
node bin/gsd-zcode.cjs install --root <dir>    # traditional, into a throwaway dir
node bin/gsd-zcode.cjs install --plugin --root <dir>
GSD_ZCODE_REAL_CLI=1 npm test                  # adds a real ZCode CLI round-trip, where one is installed
```

No build step.

## Architecture boundaries (do not cross)

- **`bin/` is the only layer that touches the filesystem and the user.** It writes, prints, parses argv, owns the manifest, edits the two shared config files and shells out to the ZCode CLI. `src/` returns `{ relativePath, content }` artifacts and never writes.
- **`src/eos.cjs` owns the handshake and the nine `ZCODE_AXES`.** Every value traces to a cited source — a verbatim quote from zcode.z.ai/en/docs, or the installed build's code. An edit to an axis needs a new quote, not an opinion.
- **`dispatch` sub-fields negotiate independently and fail closed.** `maxDepth`, `maxConcurrency`, `isolation` and `effortSurface` are `undocumented`; the engine degrades each to 0 / 1 / `none` and warns. With no depth budget `shouldFlattenDispatch` is `true` — correct for a host that forbids nesting. Do not replace a sentinel with a guessed number to silence a warning.
- **`src/projection.cjs` owns no conversion logic.** gsd-core ships first-party ZCode support, so every text transform is an upstream exported function called in the order of the official `--zcode` installer:
  - commands: `_applyRuntimeRewrites` (the zcode layout declares `converter: null`)
  - skills: `convertClaudeCommandToClaudeSkill` from the COMMAND sources → `_applyRuntimeRewrites`
  - agents: `composeWorkflow` → `applyAgentPathRewrites` → `processAttribution` → `_shieldAgentConverterPrefix(convertClaudeAgentToZcodeAgent)` → `normalizeAgentBodyForRuntime`
  - engine `.md`: `shouldCompose`/`composeWorkflow` → `stampInstalledContent` → `filterRuntimeNotesForTarget` → `_rewriteSpecTreeConfigDirForms` → `processAttribution` → `_stampNonClaudeRuntimeDefaults` → `normalizeAgentBodyForRuntime`
  - engine code: **verbatim**. The engine knows the `zcode` runtime; rewriting its code corrupts it. `tests/projection.test.cjs` asserts every non-Markdown file under `gsd-core/bin/` is byte-identical.
  - `tests/parity.test.cjs` is the proof: it runs the official installer and compares file for file. A new upstream transform shows up there.
- **Five local additions, each answering an observed ZCode behaviour. Do not grow this list without one:**
  1. `bootstrapGsdRun` — ZCode gives every Bash call a fresh shell, so the 537 blocks that call `gsd_run` bare each get a defining line. A block that already carries the engine shim is left alone; it is idempotent.
  2. `buildHooksConfig` — the engine's `zcode` descriptor declares no hook events, so the surface is declared here (`ZCODE_HOOK_EVENTS`) and every entry is a **`process`** hook with its runner resolved at install time.
  3. `pinShimEngineRoot` — under any root but `$HOME/.zcode` the engine's shim cannot see the install, so `_GSD_ENGINE_ROOT` is injected as its first candidate. `_GSD_RUNTIME_ROOT` is the **project root** (`--cwd`); never repoint it.
  4. `stampAgentModel` — the Agent tool has no per-call model, so a subagent's model can only come from its definition. It writes `model:` and `thoughtLevel:`; the two travel together, because a definition that names a model without a level is refused at dispatch.
  5. The instruction-file rewrites — ZCode loads `AGENTS.md` and never `CLAUDE.md`. `pinInstructionFileRuntime` makes the new-project workflow ask for this runtime's file (gsd-core's own derivation has no zcode branch, so it answered `.claude/CLAUDE.md`) and adds zcode to the workflow's runtime enumeration; `retargetInstructionFile` renames the file in the agents, whose convention checks are conditional on it, and in the three `/gsd-profile-user` artifacts, whose labels name what they write. The read-side mentions in other workflows are left alone: ZCode injects the workspace AGENTS.md into the primary session and into every subagent by default.
- **Hooks are table-driven; there is no shipped-file list.** `discoverHookScripts` seeds on the engine's `SETTINGS_JSON_HOOK_ROWS` + `SETTINGS_JSON_EXTENDED_ROWS` plus every `hooks/` file the engine requires, and follows the portability closure. The only names in this repo are `UNSUPPORTED_HOOKS` — product decisions, each with its reason. `buildHooksConfig` registers a row only if the projection ships its script, so the config can never dangle. `transformHookScript` also rewrites slash-prefixed `/gsd:<cmd>` mentions **inside hook messages** to `/gsd-<cmd>`: those messages are user-facing and this host registers flat commands. Only that token is touched; hook code is not.
- **The model plan is data, not a list of agents.** `src/models.cjs` maps GSD's routing tier (the engine's `AGENT_DEFAULT_TIERS`) to a model and a reasoning level. Without a plan the projection is the official installer's output, byte for byte — `tests/parity.test.cjs` applies the instruction-file and hook-message rewrites to the official side and holds the rest together.
- **Nothing is pinned that the host has not confirmed.** ZCode validates a pinned selection only at dispatch and then refuses the subagent. `resolveAgentModels` (bin/) reads the catalog under `~/.zcode/v2/` and pins the plan only when `confirmModelPlan` accepts every (model, level) in it; a `--provider` given explicitly is the one exception and is warned about. It never reads the credential store, so a signed-out session is not detected — say so in the output rather than guessing. Only identifiers are read from the catalog files and printed.
- **An unresolvable hook runner is reported, never dropped.** `buildHooksConfig` returns `unregistered` with a reason; `doctor` repeats it.
- **Path prefixes come from the engine.** `computePathPrefix` delegates to `_computePathPrefix({ isGlobal: true, … })`: a root under `$HOME` yields `$HOME/.zcode/` (or `$HOME/…/cache/…` for a plugin), any other root its absolute posix path. `SHIM_HOME_PREFIX` is the one prefix under which the shim is left untouched, which keeps a project-local `gsd-core/` ahead of this install.
- **The runtime marker is load-bearing.** `gsd-core/.gsd-runtime` containing `zcode` is what makes the engine resolve its own runtime (`GSD_RUNTIME` → `config.runtime` → marker → `claude`).
- **`~/.gsd/defaults.json` is machine-wide.** `writeRuntimeDefaults` sets `resolve_model_ids: "omit"` and `runtime` with gsd-core's installer's rules (an explicit `true` stays; `runtime` only when unset) and records it in gsd-core's own provenance sidecar, signed `gsd-zcode` — not `zcode`, so neither uninstaller reverts the other's keys. `revertRuntimeDefaults` removes a key only when no other install needs it and the value is still the one this install wrote.
- **`src/plugin.cjs` owns only the manifests.** `.zcode-plugin/plugin.json` declares `commands`/`skills`/`agents` explicitly and no `hooks` (ZCode discovers `hooks/hooks.json` itself). `marketplace.json` sits at the stage root with a relative string `source`. Every other path in the tree is baked to `pluginCacheRoot(root, version)`; `hooks/hooks.json` alone uses `${ZCODE_PLUGIN_ROOT}`. There is no `bin/gsd_run`.
- **Manifest and config policy:**
  - Two-pass install: detect every user-modified tracked file FIRST and refuse with "Nothing was written" unless `--force`; then read the user config (an unparseable file refuses here, before any write), set the shared defaults, then write; then prune tracked files this version no longer ships (only when their on-disk hash still matches). Nothing outside the root is touched before the refusal point.
  - `~/.zcode/cli/config.json` is merged, never replaced. `stripGsdHooks` removes only entries whose script is under `<root>/hooks/gsd-*`; `hooks.enabled` is set to `true` on install and put back to its recorded value on uninstall. A config the install created is deleted again. A file that cannot be parsed is never clobbered.
  - Atomic writes via `atomicWrite` (temp sibling + rename).
- **Nonce:** upstream #5637 stamps the typed-text heredoc terminator with a per-install nonce. `withArgsNonce` arms the stamper around a build; `reuse` is true only for roots under `$HOME`, which keeps a reinstall byte-stable.

## Host facts the code relies on

Read off ZCode 4.2.0 (CLI bundle 0.18.4, `resources/glm/zcode.cjs`) and zcode.z.ai/en/docs on 2026-12-12. Re-verify before building on any of them; the bundled zcode-guide docs lag the code.

- **Storage root:** `ZCODE_STORAGE_DIR || ~/.zcode`. It governs the commands, skills and agents directories and the plugin registries and cache — and nothing else.
- **User config:** `~/.zcode/cli/config.json`, located by `os.homedir()` and never by `ZCODE_STORAGE_DIR`. Hooks there are `hooks: { enabled: true, events: { <Event>: [ { matcher?, hooks: […] } ] } }`; none run unless `enabled` is `true`.
- **Seven hook events:** SessionStart, UserPromptSubmit, PreToolUse, PermissionRequest, PostToolUse, PostToolUseFailure, Stop.
- **Plugin root variable** (`${ZCODE_PLUGIN_ROOT}`, `${CLAUDE_PLUGIN_ROOT}` as the compatible alias) is expanded in hook command/args and MCP config only — never in command, skill or agent content.
- **Names:** plugin commands are not namespaced; plugin skills are `plugin:name` with the bare name as an alias; plugin agents are `plugin:agent`, plus the bare name when it is unique.
- **Agent `tools`** accepts an inline list and a YAML block list alike; only a bare `tools:` with nothing under it is dropped, which means every tool.
- **A subagent's model comes from its definition.** The Agent tool's input is `{ description, prompt, subagent_type, run_in_background? }` — no `model`. Frontmatter `model` is `providerId/modelId` (the aliases `inherit`, `main`, `sonnet`, `opus`, `haiku` mean no selection); `thoughtLevel` is stored verbatim.
- **A wrong selection is a refusal, not a fallback.** A `model` that does not parse is dropped silently and the subagent inherits the session model. One that parses but names an unknown provider or model, or comes without a reasoning level, throws `Cannot start subagent` at dispatch. Levels are exact lowercase: `low`, `high`, `max` for GLM-5.4 and GLM-5.3-Flash.
- **A coding-plan spelling stands for the current coding plan.** At dispatch the four `account:{zai,bigmodel}-{individual,team}-coding-plan` provider ids are replaced by the user's current coding plan and only the model id is checked — whatever model the session itself runs on, so a pinned subagent fails with that plan's quota error while the session runs elsewhere. Every other `account:` spelling (start, off-peak, highspeed) is an ordinary provider, used as written. No headless CLI command or RPC lists models: the catalog is `~/.zcode/v2/runtime/provider/**/zcode-builtin.json` plus the `~/.zcode/v2/provider_config.json` overlay, composed builtin rules first and a personal exact rule last. Whether an account is connected lives in the credential store.
- **User overrides sit above the definition.** Settings → Subagents writes a plugin agent's model to `~/.zcode/v2/agents-state.json` (`pluginAgentModelSelectionOverrides`, keyed `plugin:<plugin>:<name>`); for a user agent it edits the `.md` frontmatter itself. At startup ZCode rewrites agent files only to migrate legacy `builtin:` spellings.
- **Settings → Subagents never shows a definition's model.** The panel renders the override alone; without one a plugin agent is listed as *Inherit default* whatever its `model:` says. The request log (`~/.zcode/cli/log/*.jsonl`, `model.request.*` with `querySource: "subagent"`) is what shows the model a dispatch ran on.
- **The instruction file is `AGENTS.md`.** `~/.zcode/AGENTS.md`, then the nearest workspace one; `CLAUDE.md` is never read. Both are injected into the primary session and, unless a definition sets `injectAgentsMd: false`, into every subagent.
- **Command frontmatter is flat.** `allowed-tools` is documented as a comma-separated list; GSD's YAML lists read as empty, i.e. no restriction.
- **CLI behaviour:** `plugins validate <pluginDir>`; `plugins marketplace add <dir>` is idempotent and re-snapshots the stage; `plugins install <id>` re-materializes the cache every time; `uninstall` + `marketplace remove` leave the emptied cache directories and the snapshot behind.
- **`plugins list` reports `commands: 1`** for a plugin with 72 commands. `commands list` is the oracle.
- **The slash menu is not re-read for a plugin installed mid-session.** The desktop app reads a workspace's command catalogue when it opens the workspace; a task started later has the plugin's hooks but not its `/gsd-*` entries until the app is restarted.
- **The headless CLI writes to the real config.** `ELECTRON_RUN_AS_NODE=1 <ZCode.exe> resources/glm/zcode.cjs …` runs without a UI, and it files `plugins.enabledPlugins` in the real `~/.zcode/cli/config.json` even under `ZCODE_STORAGE_DIR`. Tests therefore override HOME (`USERPROFILE` on Windows), never only `ZCODE_STORAGE_DIR`. Do not install into the real `~/.zcode` from a test or a scratch script to "check" something.

## Conventions

- **CommonJS only.** `require` / `module.exports`; `.cjs` is mandatory.
- **No runtime deps.** Node built-ins only. Adding a dependency is a design change — raise it first.
- **Freeze exports:** `module.exports = Object.freeze({ … })` for `src/*.cjs`. `bin/gsd-zcode.cjs` exports pure helpers for tests, not frozen.
- Every source file starts with `'use strict';` and a header comment stating its purpose and its provenance constraints.
- Changing an axis, a conversion, the manifest format or the config/defaults surgery: read README.md fully first, then run the whole of `npm test`.

## Known deferred work

- **The engine's registry entry is stale.** `registry.runtimes.zcode` still applies `background: false`, declares no hook events for the runtime, and names `ZCODE_CONFIG_DIR` — a variable ZCode never reads. `doctor` prints declared and applied side by side. Closing the gap is an upstream change.
- **EoS registry entry** — this package is not listed in gsd-core's `docs/registries/eos.json`. That is a separate PR in the gsd-core repo.
- **`allowed-tools` is not applied** to commands, exactly as in the official install.
- **The live trial is manual.** Everything up to the real CLI accepting and installing the plugin is tested; hooks firing and a subagent dispatching inside a running task need a logged-in workspace, and are confirmed in a new task after installing.
- **The instruction-file gap is upstream's too.** gsd-core's `new-project.md` derives the runtime from branches with no zcode case, and `convertClaudeAgentToZcodeAgent` does not call `neutralizeAgentReferences` the way the codex and kimi converters do. The rewrites here are literal patches on that wording; closing the gap for good is a gsd-core change.
- **`model-catalog.json` has no tier map for zcode** (`runtimeTierDefaults.zcode` is all null), so `resolve-model` answers `''` for every agent. That is consistent — the Agent tool takes no `model=` — but GSD's own status output cannot say which model a subagent runs on.
- **No statusline, so no context warnings.** ZCode has no `statusLine` surface (the TUI renders context usage itself), and its config hooks are process hooks. `gsd-context-monitor.js` reads a bridge file only a statusline writes, so it stays in `UNSUPPORTED_HOOKS`; enabling it would be a no-op. Do not port gsd-codebuddy's statusline wiring here without a ZCode capability to attach it to.
- **gsd-core is pinned** to `1.24.0`, the version the parity tests were written against. `.github/workflows/upgrade-gsd-core.yml` runs them against each new release.
