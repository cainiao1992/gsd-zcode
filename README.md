# GSD for ZCode

[GSD](https://github.com/open-gsd/gsd-core) (Get Shit Done) for [ZCode](https://zcode.z.ai), as a thin npm package that embeds GSD's commands, skills, subagents, hooks and engine through the GSD **Host-Integration Interface** (ADR-1239, the *Embeddable Orchestration System*).

It is not a fork of GSD. Everything it installs is read from `@opengsd/gsd-core` and transformed by that package's own functions, in the same order as gsd-core's official `--zcode` installer. A test holds the two outputs together file for file (see [Differences from the official installer](#differences-from-the-official---zcode-installer)).

Two integration modes:

| | Traditional | Plugin |
|---|---|---|
| Command | `gsd-zcode install` | `gsd-zcode install --plugin` |
| What it is | Files projected into ZCode's storage root | A ZCode plugin from a local marketplace |
| Commands live in | `~/.zcode/commands/` | the plugin's versioned cache |
| Hooks are registered in | `~/.zcode/cli/config.json` | the plugin's `hooks/hooks.json` |
| Managed by | this package (manifest, hash-protected) | ZCode's plugin system |

Both give you the same surface: **73 `/gsd-*` commands, 73 skills, 36 subagents, 15 hooks and the full engine**.

**Languages:** English · [简体中文](#chinese)

## Quick start

Requires Node 24+ (the version `@opengsd/gsd-core` itself requires) and Git — npm clones the repository to run it.

The package is installed from this GitHub repository; it is not published to npm. Nothing is put on `PATH` unless you ask for it:

```bash
# Traditional: files in ~/.zcode
npx --yes github:cainiao1992/gsd-zcode install

# Plugin: a local marketplace, installed through the ZCode CLI
npx --yes github:cainiao1992/gsd-zcode install --plugin

# Check an install, or remove it
npx --yes github:cainiao1992/gsd-zcode doctor
npx --yes github:cainiao1992/gsd-zcode uninstall [--plugin]
```

`--yes` tells npm to fetch the package without asking. The first run downloads GSD's engine and its dependencies — about 200 MB — and takes a few minutes; later runs reuse npm's cache and start in seconds. To keep the command on `PATH` instead:

```bash
npm install -g github:cainiao1992/gsd-zcode
gsd-zcode install
```

Either form takes a revision after `#` — a tag, a branch or a commit. `npx github:cainiao1992/gsd-zcode#main doctor` runs the tip of `main`; without one you get the default branch.

Then **start a new ZCode task** and run `/gsd-new-project` or `/gsd-help`. Hooks load with the task. The slash menu is read when a workspace opens and is not re-read for a plugin installed while the app was running: if ZCode was open during the install, restart it.

Below, `gsd-zcode` stands for `npx github:cainiao1992/gsd-zcode`; from a checkout, for `node bin/gsd-zcode.cjs`.

## Install

```bash
gsd-zcode install [--root <dir>] [--force]     # traditional
gsd-zcode install --plugin [--root <dir>] [--stage <dir>]
gsd-zcode uninstall [--plugin] [--root <dir>] [--stage <dir>]
gsd-zcode descriptor                             # the EoS descriptor, as JSON
gsd-zcode doctor [--root <dir>]
```

Both install modes also take `--provider <id>` and `--no-models`; see [Subagent models](#subagent-models).

| Option | Meaning |
|---|---|
| `--plugin` | Plugin mode. On a terminal, `install`/`uninstall` without it ask which mode you want. |
| `--root <dir>` | ZCode's storage root. Default: `ZCODE_STORAGE_DIR` if set, else `~/.zcode`. |
| `--stage <dir>` | Plugin mode only: where the marketplace is built. Default: `<root>/gsd-zcode-plugin`. |
| `--force` | Traditional only: overwrite files changed since the last install. |
| `ZCODE_CLI` | Path to the ZCode CLI (a binary, or a `.cjs`/`.js` script). |

Without `--root`, hooks and other user-level settings always go to `~/.zcode/cli/config.json`: ZCode locates that file by the home directory, not by the storage root.

### What a traditional install writes

```
~/.zcode/
├── commands/gsd-<name>.md          # 73 commands → /gsd-<name>
├── skills/gsd-<name>/SKILL.md      # 73 skills, derived from the command sources
├── agents/gsd-<name>.md            # 36 subagents
├── hooks/                          # hook scripts + lib/ + package.json
├── scripts/                        # the package-root scripts the engine requires at runtime
├── gsd-core/                       # the engine, VERSION, .gsd-runtime
├── cli/config.json                 # your config, with the GSD hooks merged in
└── .gsd-zcode-manifest.json        # every file written, with its SHA-256
```

Two files outside the root are touched as well:

- **`~/.zcode/cli/config.json`** — the GSD hooks are merged under `hooks.events`, and `hooks.enabled` is set to `true` (ZCode runs no config hook otherwise). Everything else in the file is kept. What `enabled` was before the install is recorded in the manifest and restored on uninstall; a config file the install created is removed again.
- **`~/.gsd/defaults.json`** — GSD's machine-wide config. The install sets `resolve_model_ids: "omit"` and `runtime: "zcode"`, exactly as gsd-core's own installer does. Without `omit`, the engine falls through to Claude's tier aliases and pins ZCode subagents to `opus`/`sonnet`. An explicit `resolve_model_ids: true` is yours and is kept. A sidecar (`defaults-provenance.json`, gsd-core's format) records what this install set, and uninstall reverts a key only when no other install needs it and you have not changed it.

A reinstall changes nothing unless GSD did. Files you edited are not overwritten: the install stops before writing anything and names them; `--force` clobbers them.

## Plugin mode

```bash
gsd-zcode install --plugin
```

This builds a one-plugin marketplace and installs it through the ZCode CLI:

```
<root>/gsd-zcode-plugin/                 # the stage (--stage to move it)
├── marketplace.json                     # marketplace "gsd-zcode-local"
└── plugins/gsd-zcode/
    ├── .zcode-plugin/plugin.json
    ├── commands/ skills/ agents/
    ├── hooks/hooks.json
    └── hooks/ scripts/ gsd-core/

# installed copy, the one ZCode runs:
<root>/cli/plugins/cache/gsd-zcode-local/gsd-zcode/<version>/
```

The CLI is found in this order: `ZCODE_CLI`, `zcode` on `PATH`, then the desktop app's bundled CLI on Windows. It is driven through `plugins validate` → `plugins marketplace add` → `plugins install gsd-zcode@gsd-zcode-local`. Without a CLI, the stage is left in place and the install prints the steps to finish in the app: **Plugin Marketplace → Add → Add Plugin Marketplace** (paste the stage directory), then **Personal → gsd-zcode-local → gsd-zcode → Install**. Installed plugins are managed under **Settings → Plugins**.

Two things are specific to ZCode here:

- ZCode expands a plugin's root only in hook arguments. Every other path in the plugin is therefore baked to the cache directory above, which is why the version is in it: install with the same package version that built it.
- The engine ships with the plugin and is reached through that baked path. ZCode has no convention that puts a plugin's `bin/` on `PATH`, so there is no `gsd_run` launcher.

## What is installed

| | Count | Notes |
|---|---|---|
| Commands | 73 | `/gsd-<name>`, not namespaced in either mode |
| Skills | 73 | From the command sources; `gsd-zcode:gsd-<name>` with the bare name as alias in plugin mode |
| Subagents | 36 | The full definitions, each pinned to a model when ZCode's catalog confirms it; the 29 `.compact.md` variants are skipped (see below) |
| Hooks | 15 | See the table below |
| Engine | 839 files | `gsd-core/`, verbatim code, with `VERSION` and `.gsd-runtime` = `zcode` |

Subagents are registered by their frontmatter `name`. A `.compact.md` variant shares its full agent's name, and ZCode drops the bare name when two definitions share it — which breaks every `subagent_type="gsd-<name>"` dispatch. The official `--zcode` installer ships them; this package does not.

The `.compact.md` sources still travel, unregistered, under `gsd-core/agents/`: the engine reads its own copies at runtime.

## Subagent models

ZCode takes a subagent's model from its definition — the Agent tool has no per-call `model` — and a definition without `model:` inherits the session model. Left that way, all 36 GSD subagents run on whatever the session runs on, at its reasoning level.

An install pins each subagent by GSD's own routing tier (the engine's `AGENT_DEFAULT_TIERS`) through two frontmatter lines:

```yaml
model: account:bigmodel-individual-coding-plan/GLM-5.3-Flash
thoughtLevel: max
```

| GSD tier | Model | Reasoning level | Subagents |
|---|---|---|---|
| heavy | GLM-5.4 | `max` | 9 — planner, debugger, security-auditor, … |
| standard | GLM-5.3-Flash | `max` | 13 — executor, verifier, the researchers, … |
| light | GLM-5.3-Flash | `low` | 14 — the checkers, auditors and mappers |

To change the split, edit `TIER_PLAN` in `src/models.cjs` and reinstall.

**Nothing is pinned that ZCode has not confirmed.** ZCode checks a pinned selection only when the subagent is dispatched, and then refuses to start it (`Cannot start subagent … [reason=model-not-found]`). A definition that names a model without a reasoning level fails the same way. So the install reads the catalog the desktop app keeps under `~/.zcode/v2/` — `runtime/provider/**/zcode-builtin.json` and your `provider_config.json` overlay — and pins the plan only when both models and their levels are offered and enabled there. It cannot see whether you are signed in: that lives in the credential store, which it never reads.

The provider id is `--provider` when given, else the one of your default model when the overlay names it, else `account:bigmodel-individual-coding-plan`. That last one is a coding-plan spelling: at dispatch ZCode replaces any of the four with the coding plan you are on and checks only the model id.

| Option | Meaning |
|---|---|
| `--provider <id>` | Pin under this provider id — an API-key setup (`bigmodel-api`), or any id when no catalog can be found. Its models are confirmed on that provider's own list, and a catalog that contradicts the selection still wins: nothing is pinned then either. |
| `--no-models` | Leave every subagent on the session model. |

`doctor` reads the pinned lines back and re-checks them against the catalog as it is now. A selection ZCode has stopped offering — you disabled a model in its settings — is a failure, because every dispatch of that subagent would fail.

Four things to know:

- **A per-subagent override wins.** Settings → Subagents stores a plugin agent's model in `~/.zcode/v2/agents-state.json`, above what its definition says. For a traditional install the same screen edits the agent file itself, which the manifest then sees as modified: the next install needs `--force`.
- **This needs the desktop app.** A standalone ZCode CLI session is given no account state, so an `account:` selection cannot resolve there.
- **The settings page shows *Inherit default*.** Settings → Subagents lists a model only where you have set an override; it does not read an agent's definition. A pinned plugin subagent shows *Inherit default* there all the same — `doctor` reads the definitions back.
- **A pinned subagent runs on the coding plan, whatever the session runs on.** The swap lands on your current coding plan, so a session on another provider — the start plan, an API key — still sends its subagents there. While that plan is out of quota every dispatch fails with the plan's quota error, although the session itself keeps working. `--provider <id>` pins another plan, which suits one that is always available and always offers both models. A plan that is only available at times is reached through `--no-models`, which makes every subagent follow the session; run `install` again without it to get the tiers back.

## The project instruction file

ZCode loads `AGENTS.md` — `~/.zcode/AGENTS.md`, then the nearest one in the workspace — and never `CLAUDE.md`. By default it injects both into every subagent as well.

GSD names Claude's file. Three rewrites in the projection put its conventions where ZCode reads them:

- **`/gsd-new-project` writes `AGENTS.md`.** The workflow asks the engine for the instruction file of the runtime it derives, and gsd-core's derivation has a branch for codex, antigravity, opencode and trae only — anything else is `claude`. On ZCode that answered `.claude/CLAUDE.md`, which no ZCode session loads. The projected workflow asks for `zcode`.
- **Agents look for `AGENTS.md`.** GSD's agents key their convention checks on the file — the plan checker's compliance dimension is "SKIPPED (no CLAUDE.md found)" without it — so on ZCode those checks never ran. This is the replacement gsd-core's codex and kimi converters make.
- **`/gsd-profile-user` names the file it writes**: `AGENTS.md` in the project, `~/.zcode/AGENTS.md` for the global scope.

A hand-written `AGENTS.md` is safe: GSD's writer leaves a file without GSD markers untouched, and merges its sections into one that has them. The read-side mentions in the other workflows are left as they are — the primary session has the file injected already.

One inaccuracy is inherited: under a storage root other than `~/.zcode`, gsd-core's own path rewrite makes `/gsd-profile-user`'s *global* label name `<root>/AGENTS.md`, while the engine writes `~/.zcode/AGENTS.md`. The command's output names the real file.

## Hooks

ZCode fires seven events (["SessionStart", "UserPromptSubmit", "PreToolUse", "PermissionRequest", "PostToolUse", "PostToolUseFailure", "Stop"](https://zcode.z.ai/en/docs/hooks)); GSD's hook tables use four of them (SessionStart, PreToolUse, PostToolUse, Stop). All 15 are registered in both modes:

| Event | Matcher | Script | Timeout |
|---|---|---|---|
| SessionStart | — | `gsd-path-export.js` | 5 s |
| SessionStart | `clear` | `gsd-resume-hook.js` | 30 s |
| SessionStart | — | `gsd-session-state.sh` | — |
| PreToolUse | `Write\|Edit` | `gsd-prompt-guard.js` | 120 s |
| PreToolUse | `Write\|Edit` | `gsd-read-guard.js` | 5 s |
| PreToolUse | `Bash\|Edit\|Write\|MultiEdit` | `gsd-workflow-guard.js` | 120 s |
| PreToolUse | `Write\|Edit\|MultiEdit` | `gsd-worktree-path-guard.js` | 120 s |
| PreToolUse | `Agent\|Task` | `gsd-agent-isolation-guard.js` | 120 s |
| PreToolUse | `Write` | `gsd-write-guard.js` | 120 s |
| PreToolUse | `Read\|Grep\|Bash` | `gsd-secret-read-guard.js` | 120 s |
| PreToolUse | `Bash` | `gsd-validate-commit.sh` | 120 s |
| PostToolUse | `Read` | `gsd-read-injection-scanner.js` | 5 s |
| PostToolUse | `Bash` | `gsd-graphify-update.sh` | 5 s |
| PostToolUse | `Write\|Edit` | `gsd-phase-boundary.sh` | 5 s |
| Stop | — | `gsd-pause-hook.js` | 10 s |

Every entry is a **`process`** hook — ["starts the command with its arguments directly, without a shell"](https://zcode.z.ai/en/docs/hooks) — with its runner resolved at install time: the node that ran the installer, and the Git Bash the engine's Git-Bash policy finds. ZCode hands a `command` hook to the system shell, which on Windows is not a POSIX one, and GSD's own hook command is a POSIX wrapper that resolves node at fire time. A GUI-launched ZCode need not have node on `PATH` at all.

A runner that cannot be found is reported (`Hook not registered: <script> — <reason>`), never dropped in silence. On Windows without Git Bash, the four `.sh` hooks are the ones that go unregistered.

Left out on purpose:

- `gsd-check-update.js`, `gsd-check-update-worker.js` — GSD's npm self-update hints. You update `gsd-zcode` through npm.
- `gsd-context-monitor.js` — injects warnings from a bridge file that a statusline writes. ZCode has no statusline, so the file is never written.

## The `gsd_run` bootstrap

ZCode gives every Bash call a fresh shell: a function defined in one call is gone in the next. GSD's workflows and agents define `gsd_run` in their first code block and then call it bare in later ones — 537 blocks across 135 files — so on ZCode each of those blocks failed with "command not found". There is no `CLAUDE_ENV_FILE` here for upstream's `gsd-path-export` hook to export a path through, either.

Every fenced shell block that calls `gsd_run` without defining it therefore gets one line at its top:

```bash
GSD_TOOLS="$HOME/.zcode/gsd-core/bin/gsd-tools.cjs"; gsd_run() { node "$GSD_TOOLS" "$@"; }
```

The first block of each workflow keeps the engine's own shim untouched. Under `~/.zcode` the shim finds the engine by itself, which keeps a project-local `gsd-core/` ahead of this install — the upstream precedence. Under any other root (a custom `ZCODE_STORAGE_DIR`, a plugin cache) the shim cannot see the engine, so there the install is injected into the shim as its first candidate, leaving `_GSD_RUNTIME_ROOT` — the project root, used as `--cwd` — what it was.

## Axis provenance

`src/eos.cjs` declares ZCode's nine host-integration axes and negotiates them against gsd-core's SDK. Every value traces to the ZCode docs (verbatim, read 2026-12-12) or to the installed build's own code.

| Axis | Value | Source |
|---|---|---|
| `embeddingMode` | `declarative` | "A plugin is just a folder: a manifest plugin.json at the root, plus component directories as needed (all optional)." — [/plugin](https://zcode.z.ai/en/docs/plugin) |
| `commandSurface` | `slash-file` | "~/.zcode/commands/<command-name>.md", invoked "by typing / in the input box" — [/commands](https://zcode.z.ai/en/docs/commands) |
| `dispatch.namedDispatch` | `true` | "A subagent is a specialized agent that the primary Agent launches in its own isolated context" — [/subagents](https://zcode.z.ai/en/docs/subagents) |
| `dispatch.nested` | `false` | "No nesting: a subagent cannot dispatch subagents of its own." — [/subagents](https://zcode.z.ai/en/docs/subagents) |
| `dispatch.background` | `true` | "Allow the primary Agent to dispatch it as a background task"; "Does not wait; can keep going or even finish its turn" — [/subagents](https://zcode.z.ai/en/docs/subagents) |
| `dispatch.backgroundDispatch` | `false` | Follows from `nested: false` |
| `dispatch.subagentToolkit` | `full` | "'Default all permissions' inherits every tool" — [/subagents](https://zcode.z.ai/en/docs/subagents) |
| `dispatch.maxDepth`, `maxConcurrency`, `isolation` | `undocumented` | "Several subagents run in parallel and are summarized together", but no depth, capacity or worktree figure is published — [/subagents](https://zcode.z.ai/en/docs/subagents) |
| `modelMode` | `passive` | "Each agent type's model, reasoning effort, and tools come from its definition (`.zcode/agents/*.md` frontmatter)" — the Agent tool's own description in the installed build; models are "providerConfigRules.providerRules: the providers you added or modified" — [/configuration](https://zcode.z.ai/en/docs/configuration) |
| `hookBus` | `host` | "hooks/hooks.json in the plugin directory"; "~/.zcode/cli/config.json" — [/hooks](https://zcode.z.ai/en/docs/hooks) |
| `stateIO` | `filesystem` | A desktop application over the local filesystem |
| `transport` | `mcp` | "MCP (Model Context Protocol) connects external capabilities such as file systems, browsers, memory, databases, and web search to ZCode Agent" — [/mcp-services](https://zcode.z.ai/en/docs/mcp-services) |
| `runtime` | `electron` | "ZCode is built on Electron 44 (Chromium 152)" — [/install](https://zcode.z.ai/en/docs/install) |
| `effortSurface` | `undocumented` | "model / thoughtLevel — Specific model and reasoning effort; thoughtLevel only applies when model is set" — a per-subagent field and a chat-box menu, not an invocation flag — [/subagents](https://zcode.z.ai/en/docs/subagents) |

`undocumented` is ADR-1239's fail-closed sentinel: the engine negotiates it to the least capable value (`maxDepth` 0, `maxConcurrency` 1, `isolation: none`) and says so. ZCode forbids nesting, so a depth budget of 0 is the truth: workflows run each wave's plans inline.

### Declared vs. applied

The axes above are what ZCode can do. What the engine applies comes from its own registry entry for `zcode`, which gsd-core ships and this package cannot change — and which lags the host:

| | Declared here | Applied by gsd-core 1.25.0 |
|---|---|---|
| Background subagents | on | **off** |
| Waves | inline (depth 0) | inline (depth 0) |

`doctor` prints both, and names only the axes that differ. Do not "fix" the gap by lowering the declaration.

The registry entry is out of date in two more ways that no axis expresses: it declares no hook events for `zcode` (so the official installer registers no hooks), and it names `ZCODE_CONFIG_DIR` as the storage override — a variable ZCode never reads.

## Differences from the official `--zcode` installer

`tests/parity.test.cjs` runs gsd-core's installer into a throwaway home and compares, file for file. Everything it ships is reproduced byte for byte except:

- **Hooks.** The official installer registers none — the engine's `zcode` descriptor declares no hook events for the runtime. This package registers 15.
- **The bootstrap line** above, in later shell blocks.
- **29 `.compact.md` agents** are not registered.
- **Skills are flat.** The official default profile nests each of the six `gsd-ns-*` router skills' sub-skills beneath it and rewrites the router body. This package installs all 73 as top-level skills, the way every other GSD EoS adapter does.
- **`scripts/` is the engine's runtime closure** (11 files), not the 25 the official installer copies wholesale. The 15 it adds are dev and CI scripts nothing in the engine references. One goes the other way: `release-notes/conventional-title.cjs` is required by `undo-commit-selection.cjs` and missing from the official install.
- **A storage root other than `~/.zcode`** gets its engine pinned into the shim; the official installer has no answer there.
- **Subagent models.** The official install pins none; every subagent inherits the session model. This package pins the plan above when ZCode's catalog confirms it, and nothing otherwise.
- **The instruction file is `AGENTS.md`.** The official install has the same hole ZCode has always had with GSD: `/gsd-new-project` writes `.claude/CLAUDE.md`, which ZCode never loads. Here the new-project workflow (including its runtime enumeration), the 13 agents that name the file and the three `/gsd-profile-user` artifacts say `AGENTS.md`.
- **Hook messages name the flat command.** The official install ships user-facing suggestions such as `/gsd:quick`; this package rewrites the slash-prefixed form to `/gsd-quick`, the command ZCode actually registers. Only the message text changes, not hook code.

## Known limitations

- **`allowed-tools` is not applied.** ZCode documents it as a "Comma-separated list"; GSD ships YAML lists in its command frontmatter, which ZCode reads as an empty list — no restriction. The official install behaves the same.
- **Hooks need their runners at install time.** Node always; Git Bash for the four `.sh` hooks on Windows. ZCode exports its own Git Bash as `CLAUDE_CODE_GIT_BASH_PATH`, which is bridged to the `GSD_BASH_PATH` the engine reads.
- **`ZCODE_STORAGE_DIR` is undocumented.** It is read from the installed build, where it redirects commands, skills, agents and the plugin registries — not `~/.zcode/cli/config.json`.
- **A signed-out session is not detected.** Whether an account is connected lives in ZCode's credential store. If none is, a pinned `account:` selection fails at dispatch with `account-connection-unavailable`: re-run `install --provider <id>` or `install --no-models`.
- **The instruction-file rewrites match gsd-core's wording.** If a later gsd-core rewords the new-project workflow, the tests fail rather than the install quietly writing `CLAUDE.md` again. gsd-core is pinned, so this surfaces on upgrade, not on install.
- **Nothing here starts a session.** Tests cover the projection, the engine, both install modes and the real ZCode CLI's acceptance of the plugin; whether hooks fire, a pinned subagent starts on its model, and `/gsd-new-project` lands on `AGENTS.md` in a live task is yours to confirm in a new task after installing.

## Development

```bash
npm install
npm run lint        # node --check on every source file
npm test            # node --test
```

No build step. Zero runtime dependencies besides `@opengsd/gsd-core`.

| File | Role |
|---|---|
| `bin/gsd-zcode.cjs` | CLI: install / uninstall / descriptor / doctor, manifest, config surgery, plugin orchestration |
| `src/eos.cjs` | The nine axes and the handshake against gsd-core's SDK |
| `src/projection.cjs` | Reads gsd-core and emits `{ relativePath, content }` artifacts through upstream transforms |
| `src/models.cjs` | The subagent model plan, and its check against ZCode's provider catalog |
| `src/plugin.cjs` | The plugin tree and its marketplace; reuses the projection for everything else |
| `tests/` | Unit tests, end-to-end round-trips in throwaway HOMEs, and the parity test |

Tests never touch the real `~/.zcode` or `~/.gsd`: every run gets a throwaway HOME. One test is opt-in — `GSD_ZCODE_REAL_CLI=1 npm test` also drives a real ZCode CLI through a plugin round-trip, if one is installed.

[AGENTS.md](AGENTS.md) has the architecture rules and the host facts the code relies on.

## License

Apache-2.0

---

<a id="chinese"></a>

## 中文说明

**Languages:** [English](#gsd-for-zcode) · 简体中文

`gsd-zcode` 是 [GSD](https://github.com/open-gsd/gsd-core) 的 **ZCode EoS 适配器**。它不 fork GSD：安装所需的命令、技能、子代理、hooks 和引擎全部从 `@opengsd/gsd-core` 读取，并调用该包自己的转换函数，顺序与官方 `--zcode` 安装器一致；parity 测试会逐文件对比两者输出。

### 两种安装方式

| | 传统模式（文件投影） | 插件模式 |
|---|---|---|
| 命令 | `gsd-zcode install` | `gsd-zcode install --plugin` |
| 文件位置 | `~/.zcode/{commands,skills,agents,hooks,gsd-core}` | `~/.zcode/cli/plugins/cache/gsd-zcode-local/gsd-zcode/<version>` |
| hooks 注册位置 | `~/.zcode/cli/config.json` | 插件内的 `hooks/hooks.json` |
| 管理方式 | 本包 manifest + SHA-256 哈希保护 | ZCode 插件系统 |
| 命令名 | 两种模式都是扁平的 `/gsd-*` | 同左 |

两种模式都提供：73 个命令、73 个 skills、36 个子代理、15 条 hooks 和完整引擎。

### 快速开始

需要 Node 24+（`@opengsd/gsd-core` 的要求）和 Git。首次运行会下载约 200 MB 的引擎与依赖，之后走 npm 缓存。

```bash
# 传统模式
npx --yes github:cainiao1992/gsd-zcode install

# 插件模式（构建本地 marketplace，再通过 ZCode CLI 安装）
npx --yes github:cainiao1992/gsd-zcode install --plugin

# 检查 / 卸载
npx --yes github:cainiao1992/gsd-zcode doctor
npx --yes github:cainiao1992/gsd-zcode uninstall [--plugin]
```

也可以全局安装后用 `gsd-zcode ...`。安装完成后**新开一个 ZCode 任务**再执行 `/gsd-new-project` 或 `/gsd-help`；如果安装时 ZCode 已经打开，插件命令需要重启应用才会出现在 `/` 菜单。

### 常用参数

- `--root <dir>`：ZCode storage root，默认取 `ZCODE_STORAGE_DIR`，否则 `~/.zcode`。
- `--stage <dir>`：插件模式的 marketplace 暂存目录。
- `--provider <id>` / `--no-models`：见下方“子代理模型”。
- `--force`：仅传统模式，覆盖上次安装后被手动修改的文件。
- `ZCODE_CLI`：指定 ZCode CLI（二进制或 `.cjs`/`.js` 脚本）。

注意：用户级 hooks 永远写入 `~/.zcode/cli/config.json`，ZCode 按 home 目录定位该文件，不跟随 `--root`。

### 安装做了什么

- 写入 73 个命令、73 个 skills、36 个子代理、hooks、运行时 scripts 和完整 `gsd-core` 引擎；
- 合并 `~/.zcode/cli/config.json` 的 `hooks.events`，并把 `hooks.enabled` 设为 `true`（ZCode 默认不跑配置 hooks）；原值和原有配置都会保留/还原；
- 设置 `~/.gsd/defaults.json` 的 `resolve_model_ids: "omit"` 和 `runtime: "zcode"`，避免子代理解析到 Claude 的 `opus`/`sonnet`，并用 provenance sidecar 记录归属；
- 写入 `.gsd-zcode-manifest.json`，卸载时按清单和哈希精确删除；
- 用户配置不可解析时，安装会在**写入任何文件之前**拒绝，不会破坏原文件。

### 子代理模型

ZCode 的 Agent 工具不支持按次传 `model`，模型只能来自子代理定义里的 `model`/`thoughtLevel`。安装时会按 GSD 的路由层生成模型计划：

- 默认只 pin ZCode 模型目录能够确认的模型；
- `--provider <id>` 允许在目录无法确认时按该 provider 强行 pin；
- `--no-models` 不 pin，所有子代理继承会话模型。

如果 pin 的 provider/model 在派发时无法解析，ZCode 会拒绝启动子代理（`Cannot start subagent`），不会静默回退。

### 指令文件与 hooks

- ZCode 只加载 `AGENTS.md`（用户级 `~/.zcode/AGENTS.md`，项目级最近的 `AGENTS.md`，直到 git root），不读 `CLAUDE.md`。投影会把 new-project 和 profile-user 相关文案改写到 `AGENTS.md`。
- ZCode 的配置 hooks 是 **process** 型（进程）hook，只有 `hooks.enabled: true` 才会运行；ZCode 支持 7 个事件，本项目在 `SessionStart`、`PreToolUse`、`PostToolUse`、`Stop` 上注册 15 条。
- **没有 statusline，因此没有上下文告警**：ZCode 的 TUI 自己显示上下文用量，没有 `statusLine` 接口；`gsd-context-monitor.js` 依赖 statusline 写的 bridge 文件，所以被有意跳过（`UNSUPPORTED_HOOKS`）。

### 已知限制

- **嵌套派发被压平**：gsd-core 的 `zcode` registry entry 仍是 `background: false`、无 hook 事件、深度/并发/隔离为 `undocumented`，engine 会 fail-closed 到内联、串行执行。
- **`allowed-tools` 不生效**：ZCode 文档要求逗号分隔，而 GSD 的命令 frontmatter 是 YAML 列表，会被读成空列表（官方安装同样如此）。
- **指令文件改写依赖上游措辞**：gsd-core 改动 new-project 文案时 parity 测试会失败，而不是静默写回 `CLAUDE.md`。
- **插件路径是烘焙的**：不要手动移动插件缓存目录；装插件时请使用与构建时相同的包版本。
- **真实会话需要手动验收**：测试覆盖投影、引擎、两种安装模式和真实 ZCode CLI 对插件的接受；hooks 是否触发、pin 的子代理是否按模型启动，需要在新任务里确认。

### 开发

```bash
npm install
npm run lint
npm test
```

无构建步骤。测试全部使用临时 HOME，不会写入真实的 `~/.zcode` 或 `~/.gsd`。`npm test` 包含与官方 `--zcode` 安装器的逐文件 parity 对比；`GSD_ZCODE_REAL_CLI=1 npm test` 会额外跑一次真实 ZCode CLI 的插件回环。CI 在 push/PR 上跑 lint、测试和 `doctor`。

### 相关链接

- 仓库：https://github.com/cainiao1992/gsd-zcode
- 发布：https://github.com/cainiao1992/gsd-zcode/releases
- GSD 引擎：https://github.com/open-gsd/gsd-core
- ZCode 文档：https://zcode.z.ai/en/docs
