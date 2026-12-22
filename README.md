# Yuri — Desktop AI Voice Companion

Yuri is an always-available, voice-first AI assistant for macOS. She listens, sees your screen, talks back in real time, runs tools on your machine, remembers people and past conversations, schedules background tasks, and manages a team of specialist agents — all from a desktop app backed by a local daemon.

Yuri is built around a **pluggable brain**: she can think with her own opencode server, Claude Code, or Antigravity (agy), and you choose which agent handles each job. She watches the user's own coding sessions in iTerm2 through an Agent Notch, connects to external platforms (mail, calendar, chat, code hosting) through an Integrations hub, and keeps a persistent activity log and memory graph.

> **Status:** active development. Contributions welcome — see [CONTRIBUTING.md](CONTRIBUTING.md).

**[Setup guide](docs/SETUP.md)** · **[Contributing](CONTRIBUTING.md)** · **[Security](SECURITY.md)** · Licensed under [Apache-2.0](LICENSE)

---

## Table of contents

- [What Yuri can do](#what-yuri-can-do)
- [Architecture](#architecture)
- [Repository layout](#repository-layout)
- [Prerequisites](#prerequisites)
- [Setup](#setup)
- [Running in development](#running-in-development)
- [Building & packaging](#building--packaging)
- [Configuration](#configuration)
- [Runtime data & files (`~/.yuri/`)](#runtime-data--files)
- [Key subsystems](#key-subsystems)
- [Testing & verification](#testing--verification)
- [Troubleshooting](#troubleshooting)
- [Conventions](#conventions)

---

## What Yuri can do

### Voice conversation
- **Real-time voice conversation** via Gemini Live (speech in, speech out) on `gemini-3.1-flash-live-preview` (the voice Kira runs on `gemini-4-live`).
- **Engagement gate** — Yuri responds only when she's actually being addressed, not to ambient speech or you talking to someone else. Three gate modes: `classifier` (a Gemini call judges "addressed to Yuri?"), `wakeword` ("Hey Yuri" only — cheapest), or `continuous` (Gemini's own turn detection on a live mic stream).
- **Speaker awareness** — local voiceprints (WeSpeaker ResNet34 on onnxruntime-node) tell speakers apart and recognize returning people across sessions. She greets a recognized person by name.
- **Barge-in** — interrupt Yuri by speaking; gated on output route (headphones vs speakers).
- **Screen vision** — share your screen and ask "what is this?"; frames stream into the Live session and the current frame is attached to each addressed question.

### Brains & reasoning
- **Pluggable brain** — Yuri's thinker can be **opencode** (her own pinned v2 server), **Claude Code** (`claude -p`), or **Antigravity** (`agy -p`). You pick which agent is your brain, with fast/deep/max tiers per agent.
- **Two-tier dispatch** — the voice layer handles conversation; anything non-trivial is delegated to a background brain asynchronously.
- **Job agents** — background work (`dispatch_subagent`) can run on opencode, Claude Code, or Antigravity, each using your own login and settings.
- **Smart tiers** — fast/deep/max model selection is decided in the router (no extra model call), driven by the voice `depth` hint or a pure heuristic.
- **No fallback silently** — if a brain can't do the work safely, the next configured brain is tried; opencode is the implicit last resort.

### Specialist team
- **Specialists** — roles you (or Yuri) build on top of an agent: name, "good at" line, instructions, model + effort, permission level (`readonly` | `ask` | `edits`), folders, connectors, skills.
- **Team page** — Live constellation (Yuri in the centre, each active specialist tethered to her), Specialists list, Agents status, History, Decisions, Rules.
- **Satellites** — active specialist runs orbit Yuri's orb as initialled dots; click to open a run drawer.
- **Yuri's judgment** — hard lines (immutable safety rules) → shipped rules → Yuri's tool-free judgment brain → you. Every decision is logged and reviewable; verdicts become rules.
- **Import** — Yuri finds your Claude Code subagents (`~/.claude/agents/`) and opencode agents (`~/.config/opencode/agents/`) and offers them as specialists to import.

### Routines (scheduled / repeating work)
- Create routines by voice or the Routines page: instruction + schedule (`once`, `daily`, `weekly`, `every N minutes`) + delivery mode (`next greeting`, `right away`, `quiet`).
- Runs happen in the background ahead of time; results are delivered at your first greeting, spoken now, or logged quietly.
- Catch-up for missed slots; at most 2 concurrent runs; 10-minute cap per run with stall detection and one retry.
- **Allow mode** (`allowChanges`): a routine may make writes unattended, scoped to that one run, auto-approved once per ask and logged as "Changes Yuri approved automatically." Turning allow mode on by voice needs an on-screen yes.

### Integrations (connect external platforms)
- **Integrations hub** — one connection per platform, credentials in the macOS Keychain, write approvals on screen.
- **Connectors** — GitHub (PAT / OAuth), Slack (OAuth), Gmail + Google Calendar (shared Google sign-in via a local MCP server). Custom connectors can be added from the UI.
- **Voice fast path** — `find_connected_tools` / `use_connected_tool` let the Live model call connected tools directly, no reconnect.
- **Background agents** (Claude Code, opencode jobs) reach platforms through Yuri's loopback MCP endpoint, with per-run bearer tokens and write approvals.

### Memory & recall
- **One continuous conversation** — all messages live in a single `main` thread across sessions and restarts. Older days are compacted into dated summaries; today and yesterday stay word-for-word.
- **Federated memory** — SQLite-backed conversation history + durable facts/preferences extracted at conversation end; semantic recall (hybrid search); per-person voiceprint + profile files.
- **Layered personality** — `identity.md`, `policy.md`, `playbook.md`, `user.md`, and `people/<id>.md` composed into the Live system prompt.
- **Memory vault** — files, index, Obsidian vault option; embedding backfill.
- **Memory graph** — 3D graph of memories and people with glow sprites (WASM-rendered).

### Activity & spend
- **Activity Log** — live feed of what Yuri is doing (tools, thinking, tasks, problems), persisted 7 days with paging, filters, and text search. Failures surface as on-screen toasts.
- **Spend / daily budget** — per-model usage tracking, daily budget gate, `over_budget` card that asks once per day.

### Ambient awareness, proactive help, lessons
- **Ambient awareness** — a local timeline of what is happening around you, kept 30 days in SQLite: the app and document in focus (an AppleScript poll every 10 s, deduped; browser tab URL for Safari / Chrome / Arc only if you turn on "Include browser page addresses", query stripped), your agent sessions' notable moments (started, error, stopped responding, finished, asked), and — only if you turn it on — a one-line screen note at most 8 times a day. Frames are never stored. Muted apps are never recorded.
- **Around you** — the last ~90 minutes, condensed, in her voice prompt and every think brief; `yuri_what_happened` answers "what was I doing at 3pm?" from the same local rows (no model call).
- **Proactive suggestions** — when one of your agent sessions keeps failing or stops responding, Yuri may offer help: at most 3 a day, never mid-turn or while she is busy, nothing spoken in quiet hours. A card with Do it / Show me / Not now; she never acts on her own.
- **Lessons** — corrections you speak ("deploy with pnpm, not npm") are picked up by the memory pass that already runs, and how her offers land is counted; the best of these go into her prompt as notes. Settings → What I've learned lists them, with Delete. A weekly tidy-up merges duplicates.
- **Her playbook** — she can add a section to `~/.yuri/playbook.md` herself (undoable in Settings); rewriting one asks you on screen first. She can edit no other file.

### Agent Notch (watch the user's own agents)
- **Agent watch** — watches your own Claude Code, OpenCode, and agy sessions in iTerm2 through hooks on a Unix socket (`~/Library/Application Support/AgentNotch/hook.sock`).
- **Session list** — Yuri's jobs and your own agent sessions in one list, with state, activity, model, context.
- **Approvals & questions** — answer approval prompts and agent questions from the notch (click or voice, owner-only for voice).
- **Type into iTerm2** — send one line at a time into any watched session (needs Automation permission).
- **Recent / transcripts** — past sessions per agent, read-only, cached 30s.

---

## Architecture

```
┌─────────────────────────────┐          WebSocket (ws://localhost:9600)
│  apps/desktop-ui (Electron) │◀───────────────────────────────────────┐
│  • main: window/tray, screen │                                        │
│    capture handler, spawns   │                                        │
│    the daemon when packaged  │                                        │
│  • renderer: React UI, mic   │                                        │
│    capture, audio playback   │                                        │
└─────────────────────────────┘                                        │
                                                                         ▼
                                                   ┌──────────────────────────────────┐
                                                   │  apps/daemon (Node)                │
                                                   │  • server.ts: WS server, Gemini    │
                                                   │    Live session, engagement gate,  │
                                                   │    speaker ID, screen frames        │
                                                   │  • orchestrator: tools + MCP +     │
                                                   │    brain + task scheduler           │
                                                   │  • brain/: pluggable brains        │
                                                   │    (opencode, Claude Code, agy)     │
                                                   │  • connectors/: Integrations hub   │
                                                   │  • routines/: scheduled jobs       │
                                                   │  • specialists/: specialist team   │
                                                   │  • notch/: Agent watch             │
                                                   └──────────────────────────────────┘
                                                        │            │            │
                                        ┌───────────────┘            │            └────────────┐
                                        ▼                            ▼                         ▼
                               SQLite (~/.yuri/yuri.db)     opencode server    MCP servers / connectors
                               conversations, messages,   (127.0.0.1:4196,   (stdio / SSE /
                               embeddings, memories,        the thinker)        streamable-http)
                               tasks, persons, routines,  ~64 MB staged deps   Keychain tokens
                               specialists, activity,
                               spend, decisions
```

### The daemon ⇄ UI contract

Renderer and daemon talk over one WebSocket (`ws://localhost:9600`). Every message type is handled on **both** sides:

- **Daemon → UI:** `audio`, `user_transcription`, `model_transcription`, `status`, `interrupted`, `engagement`, `person`, `activity`, `activity_snapshot`, `activity_page`, `memory_sync`, `mcp_servers_update`, `connectors_state`, `spend_state`, `thinker_status`, `brain_tasks`, `brain_models`, `session`, `routines_state`, `calendar_glance`, `specialists_state`, `specialist_decision`, `specialist_policy`, `agent_sessions_state`, `agent_watch_status`, `agent_question`, `permission_request`, `permission_reply`, `permission_resolved`, `error`, `thread`, `day_archive`, `notify`, `routine_result`, `routine_op_result`, `specialist_op_result`, `specialist_history`, `specialist_decisions`, `specialist_imports`, `connector_custom_result`, `agent_action_result`, `agent_transcript`, `agent_recent`, `agent_reach_plan`, `agent_reach_result`, `brain_open_terminal_result`, `suggestion`, `suggestion_resolved`, `lessons_state`, `playbook_changes`.
- **UI → Daemon:** `utterance`, `audio` (continuous mode only), `user_interrupted` (barge-in), `audio_route`, `get_thread`, `get_day_archive`, `get_activity_page`, `get_spend`, `update_spend`, `update_settings`, `get_thinker_models`, `cancel_brain_task`, `brain_open_terminal`, `connector_connect`, `connector_disconnect`, `connector_add_custom`, `connector_update_custom`, `connector_remove_custom`, `connector_tool_mode`, `create_routine`, `update_routine`, `pause_routine`, `resume_routine`, `delete_routine`, `run_routine_now`, `skip_routine_today`, `preview_routine`, `get_routine_runs`, `stop_task`, `get_calendar_glance`, `get_specialists`, `create_specialist`, `update_specialist`, `delete_specialist`, `set_specialist_enabled`, `undo_specialist_change`, `get_specialist_history`, `get_specialist_decisions`, `set_decision_verdict`, `delete_specialist_rule`, `add_specialist_rule`, `update_specialist_rule`, `set_default_rule`, `mark_decisions_seen`, `mark_specialist_changes_seen`, `get_specialist_imports`, `dismiss_specialist_import`, `agent_watch_install`, `agent_watch_remove`, `agent_watch_plan`, `agent_watch_status_get`, `agent_question_reply`, `agent_request_release`, `voice_owner_get`, `voice_owner_set`, `agent_action_propose`, `agent_action_confirm`, `agent_action_cancel`, `agent_focus`, `agent_transcript_get`, `agent_recent_get`, `agent_ask_reply`, `agent_reach_plan`, `agent_reach_install`, `agent_reach_remove`, `suggestion_feedback`, `delete_lesson`, `undo_playbook_change`, `permission_reply` (with `yuri-` / `aw-` ids).

---

## Repository layout

```
apps/
  daemon/                 @yuri/daemon — Node daemon (bundled with esbuild to dist/index.cjs)
    src/
      index.ts            Entry point
      server.ts           WS server, Gemini Live, engagement gate, speaker ID, screen frames, message routing
      config.ts           Config resolution (DEFAULT ← ~/.yuri/config.json; .env imported ONCE)
      settings.ts         Runtime settings management
      system-instruction.ts  Live system prompt assembly
      session-owners.ts   Primary window / voice session ownership
      socket-auth.ts      WS upgrade auth (Origin + token)
      activity-log.ts / activity-page.ts  Activity log (in-memory ring + persisted 7-day history)
      job-manager.ts / job-progress.ts / job-groups.ts  Background job management + orchestrated groups
      orchestrator.ts     Top-level orchestration
      usage-meter.ts      API usage metering
      system-path.ts      Widens daemon PATH for Finder-launched apps
      brain/              Pluggable thinker system (opencode, Claude Code, agy)
      connectors/         Integrations hub (hub, endpoint, consumers, Keychain, OAuth, logos)
      routines/           Scheduled/one-off jobs (runner, schedule, service, delivery, grants)
      specialists/        Specialist team (service, validate, run, roster, judge, rules, import, handback)
      thread/             Conversation thread (compaction, period roll-ups, summaries)
      spend/              Spending ledger + daily budget gate
      home/               Calendar glance
      projects/           Per-project memory (hub, notes, brief, bootstrap)
      vault/              Memory vault (files, index, Obsidian)
      memory-graph/       Memory graph construction
      notch/              Agent watch daemon glue
      mcp/                Legacy MCP server manager
      tasks/              Background task scheduler + stop-when predicates
      tools/              macOS tools (shell, filesystem, clipboard, AppleScript, screen capture, keyboard, mouse, apps, open-path, web-search, git)
      agents/             Voice-callable tool agent
      providers/          Gemini key pool + text provider
      mac-permissions/    macOS permission notices
      e2e-mode.ts         E2E test mode (compiled out of production builds)
      *.test.ts           Unit tests next to source
  desktop-ui/             @yuri/desktop-ui — Electron app (electron-vite: main / preload / renderer)
    src/main/             Windows, tray, screen capture, daemon spawn, mac permissions, setup state, notch window
    src/preload/          Electron preload (contextBridge)
    src/renderer/         React UI
      components/         Shell (rail, stage, orb, dock, satellites, run drawer), home cards, views (Chat, Settings, Memory, Activity, Integrations, Routines, Team, Tools, Models, Usage, Harness), setup, UI primitives
      hooks/              useDaemonSocket (main WS link), useScreenShare, useSharedSession, useWakeWord, useMacPermissions
      stores/             Zustand stores (~30): activity, agents, appearance, audio, brainTasks, calendar, chat-history, connection, conversation, engagement, integrations, jobs, permissions, routines, settings, setup, specialists, spend, thinker, tools, ui, usage, vault
      lib/                Pure logic: audio segmentation, brain choice/progress, link/bus/mute, orb geometry+ticker, satellites, glow sprites, spend formatting, activity history, approval groups, bulk gate
      notch/              Agent Notch UI (session pane, Recent, settings, companion stage)
      styles/             Design system CSS (base, shell, home, views, team, satellites, run-drawer, notch, mochi, setup, showcase)
  e2e/                    @yuri/e2e — End-to-end test suite (temp-HOME daemon harness, fake brain, Playwright)
  notch/                  @yuri/notch — Standalone Agent Notch skeleton (own Electron, no daemon/voice)

packages/                 Shared workspace packages (imported via built dist)
  shared-types/           Config + message + tool types (single source of truth)
  memory-engine/          SQLite (better-sqlite3) stores: conversation, person, thread, period, activity, routine, specialist, specialist-decision, spend, task, work-log, vault-index, usage, harness
  voice-engine/           Speaker voiceprints (WASM: cosineSim, blobToVec, vecToBlob)
  mcp-client/             Hand-rolled MCP client + transports (stdio / SSE / Streamable HTTP)
  connectors/             Pure connector logic: catalog, manifests, OAuth/PKCE, write policy, summaries
  agent-watch/            Node-only hook server, adapters (claude/agy/hermes/opencode), session registry, WatchEngine
  opencode-plugin/        Yuri's opencode plugin (tools, context/evaluate hooks, execute.before session stamp)
  agent-core/             Core agent types/utilities
  tool-system/            Tool registry + permission tiers
  vision-engine/          Vision types

docs/                     Design specs and implementation plans (historical record)
scripts/                  version.mjs (app version bumping), build-app.js, add-js-extensions.js, resolve-symlinks.js
```

---

## Prerequisites

- **macOS** (Yuri controls the macOS environment; screen capture needs Screen Recording permission; iTerm typing needs Automation permission).
- **Node 22+** and **pnpm 11** (`packageManager` pins `pnpm@11.5.2`).
- A **Gemini API key** (`YURI_GEMINI_API_KEY`). See [the quota note](#a-note-on-gemini-free-tier-quota).
- **(Optional) opencode** (for the thinker brain — Yuri starts her own private server from your installed opencode 2.x, sharing your `~/.config/opencode` setup; without one she downloads a pinned opencode v2.6.3 into `~/.yuri/opencode/`. She never updates your opencode or touches a server you run).
- **(Optional)** Claude Code and/or Antigravity CLI for alternative brains; MCP servers / platform accounts for Integrations.

---

## Setup

**New here? Follow [docs/SETUP.md](docs/SETUP.md)** — it takes a clean Mac to a
running Yuri, including macOS permissions, the native-dependency traps, and the
Gemini quota reality. The summary below assumes you know the stack.

```bash
pnpm install
pnpm dev
```

You do **not** need a `.env` file: paste your Gemini key into the setup screen
and every setting lives in `~/.yuri/config.json`. `.env` is optional and is
imported once, then ignored.

`pnpm install` is governed by `pnpm-workspace.yaml`:
- **`allowBuilds:`** lists which native deps may run install scripts. `better-sqlite3`, `electron`, `esbuild`, `@google/genai`, `protobufjs` are **built**; `onnxruntime-node` is **not** (`false`) — its prebuilt napi binaries ship inside the tarball, and its install script only fetches GPU providers Yuri does not use.
- Leaving those entries as unresolved placeholders makes `pnpm install` fail with `ERR_PNPM_IGNORED_BUILDS`.

---

## Running in development

```bash
pnpm dev
```

`turbo dev` runs everything: the daemon (`tsx watch src/index.ts`) and the Electron app (`electron-vite dev`). The daemon listens on `ws://localhost:9600`.

- **The daemon hot-reloads on `src` changes** (tsx watch). But changes to a **workspace package** (e.g. `@yuri/mcp-client`) require rebuilding that package's `dist` and restarting the daemon — the daemon resolves packages via their built `dist`.
- **Electron `main`-process changes require a full app restart** (quit from the tray, relaunch).

---

## Building & packaging

```bash
pnpm build      # turbo build — compiles all packages + daemon esbuild bundle + renderer
pnpm typecheck  # turbo typecheck (depends on ^build)
pnpm package    # build, then electron-builder to produce a desktop app
```

The daemon prod bundle is a single esbuild CJS file. Native / unbundleable modules are kept **external**: `better-sqlite3` and `onnxruntime-node` (see `apps/daemon/package.json` `build` script). Forgetting an external produces *"No loader is configured for .node files"*.

### Packaging gotchas (read before shipping)

- **The packaged daemon runs on Electron's Node**, not yours. `src/main/index.ts` starts it with `fork(daemonPath)` under `ELECTRON_RUN_AS_NODE`. Its native modules must match **Electron's ABI** (133 on Electron 35), not the workspace's system-Node ABI (137 on Node 24). `pnpm package` runs `scripts/stage-daemon-deps.mjs` first, which fetches better-sqlite3's Electron prebuild into `resources/daemon-deps/` for `extraResources` to ship as `Resources/daemon/node_modules`.
- **A packaged app must be tested from OUTSIDE the repo.** The daemon bundle keeps its externals external, so Node resolves them by walking up from `Resources/daemon/dist`. While `Yuri.app` sits in `apps/desktop-ui/dist/`, that walk reaches the workspace's `node_modules` and everything appears to work; from `/Applications` it dies on `require('better-sqlite3')`. Copy `Yuri.app/Contents/Resources/daemon` to `/tmp` and run it there before believing a build.
- **`npmRebuild: false`** in the builder config is deliberate — the staging script already produces the right binary.
- **The model cache MUST live outside the bundle.** A path inside `node_modules` is read-only in an installed `.app`. The daemon passes `MODEL_CACHE_DIR` (`~/.yuri/models`); dev and the packaged app then share one download. The 26 MB WeSpeaker ResNet34 model is deliberately NOT bundled — fetched once (pinned commit + sha256) into `~/.yuri/models/speaker/`.
- **Don't swap the speaker model casually.** Voiceprints are tagged per model (`person_voiceprints.model`) and only ever compared within one model, so a change makes every enrolled voice unknown once. A new model also needs its own thresholds — the defaults are on ResNet34's scale. Measure with `pnpm --filter @yuri/daemon speaker-eval <dir>` before proposing one.

---

## Configuration

Config is resolved by `apps/daemon/src/config.ts` as: **`DEFAULT_CONFIG` ← `~/.yuri/config.json` ← environment variables** (env wins). UI changes are persisted back into `~/.yuri/config.json`. `.env` values are imported ONCE (migrated into `config.json` on first read) and then ignored — a stale `.env` line never silently undoes a UI change.

### Environment variables (`.env` at repo root)

| Variable | Purpose | Default |
|---|---|---|
| `YURI_GEMINI_API_KEY` | Gemini API key (required) | — |
| `YURI_GEMINI_WAKE_MODEL` | Wake-word ("Hey Yuri") check | `gemini-3.1-flash-lite` |
| `YURI_GEMINI_CLASSIFIER_MODEL` | "Addressed to Yuri?" classifier | `gemini-2.5-flash` |
| `YURI_GEMINI_MEMORY_MODEL` | Memory + per-person profile extraction | `gemini-flash-latest` |
| `YURI_PORT` / `YURI_HOST` | Daemon WebSocket bind | `9600` / `localhost` |
| `YURI_THINK_PROVIDER` / `YURI_THINK_MODEL` | Override the opencode thinker model | opencode default |
| `YURI_PROJECT_DIRS` | Comma-separated dirs Yuri may work in | — |

### Config sections (`~/.yuri/config.json`)

| Section | What it holds |
|---|---|
| `server` | WS port + host |
| `voice` | Language, voice name (Kore, Aoede, Leda, Zephyr, Puck, Charon, Fenrir, Orus), push-to-talk key, system prompt |
| `engagement` | Gate enabled/mode (`classifier`/`wakeword`/`continuous`), barge-in, follow-up window, passive capture, speaker ID thresholds |
| `ai` | Gemini key pool + per-role model pools (gate/text/embeddings/voice), thinker override, **pluggable brain** (`primary` + up to 3 fallbacks, smart tiers), harness flag |
| `usage` | Daily quota reset timezone, per-model request limits |
| `spend` | Daily budget in USD (unset = no gate) |
| `mcpServers` | Legacy MCP server entries (migrated into Integrations once) |
| `connections` | Connected platform accounts (secrets in Keychain, never here) |
| `connectorRedirectPort` / `connectorAgentPort` | Loopback ports for OAuth and agent-to-Yuri reach |
| `projectDirs` | Absolute paths Yuri can access |
| `agents` | Which background agents (opencode / Claude Code / Antigravity) Yuri may use, and their models |
| `opencode` | Yuri's opencode server port (default 4196) |
| `memoryVault` | Where markdown memory lives (`app` = `~/.yuri/vault`, or `obsidian`) |
| `vaultEmbedDailyCap` | Max user-note embeddings backfilled per day |
| `awareness` | Ambient awareness (Settings → Awareness has the first two): `enabled`, `urls` (browser page addresses, off by default), `mutedApps`, `screen` (`enabled` — off by default —, `minGapMin` 30, `dailyCap` 8), `proactive` (`maxPerDay` 3, `quietHours` like `"22:00-07:30"`), `detectors` overrides (`repeated-failure`, `long-stall` on; `focus-churn` off) |

### Settings → Her brain

`settings.brain` (`{primary, fallbacks?, smartTiers?}`) is validated by `parseBrainSetting`; invalid fields are answered through `settings_config.errors`, valid ones still save. A save re-announces `thinker_status` and warms a newly chosen brain. `get_thinker_models` takes `{force?: true}` (Settings → Refresh re-checks a FAILED CLI agent) and is answered by `thinker_models` with providers/available plus `agents[]` (`{agent, status, capabilities, models (with efforts), defaults}`).

---

## Key subsystems

### The brain (pluggable thinker)

Yuri's brain is **not** hard-wired to one agent. The `BrainRouter` is the one thing callers see; `ai.brain` resolves to an ordered `BrainChoice[]` (primary + up to 3 fallbacks). With no `ai.brain` in config, the router has exactly one choice — opencode from `ai.thinker` — and everything runs today's opencode path word for word.

**Brains today:** opencode (Yuri's own pinned v2 server), Claude Code (`claude -p`), Antigravity (`agy -p`). Codex and others follow the same adapter contract.

| Capability | What it means |
|---|---|
| `toolFreeRuns` | Can run with no tools at all → may do roll-ups (summaries). agy lacks this and is skipped for roll-ups. |
| `approvals` | `cards` / `shell-only` / `none` — whether tool approvals route to Yuri's on-screen cards. |
| `yuriTools` | Yuri's MCP tools (memory, connectors, ask, notify, delegate) reach this brain. |
| `chooseSessionId` | The session id is known before spawn. |
| `reportsCost` | The brain reports its own cost estimate; otherwise tokens only. |
| `persistsAlways` | An "Always" answer can be saved in a Yuri-owned place. |
| `enforcedReadonly` | The brain can enforce a read-only profile. |
| `auditedEdits` | Edits can be recorded for your review. |

**How work is routed:**
- **Thinks and roll-ups** walk the brain list; `BrainUnavailable` or a `BrainTimeout` moves to the next brain. The Activity trace names each agent tried.
- **Jobs, routines, and studies** run on the first capable brain — no mid-job fallback (side effects make silent re-runs unsafe).
- **One think-wide deadline:** `t0 + max(timeoutMs, 240 s) + 90 s`; each attempt gets what is left; `capMs` is a hard cap every brain must honour.
- **Tiers:** fast / deep / max per agent. The voice model's `depth` hint (`quick`/`deep`/`max`) wins; otherwise a pure heuristic (`thinkTier`). Roll-ups → fast; studies/jobs/routines → deep; a think reaches max only by explicit `depth: 'max'`. A quick think that fails is retried once on deep before another agent.

**Live progress:** every think/job/routine/study/roll-up is visible while it runs (`brain_tasks` WS messages, broadcast on change, throttled to 4/s, kept 10 min). The Home **In motion** card lists Yuri's tasks first; the dock **Doing** pill shows live stage text.

### Agent watch (notch Phase 2)

Yuri watches **your own** coding agent sessions (Claude Code, OpenCode, agy) in iTerm2 through hooks on a Unix socket (`~/Library/Application Support/AgentNotch/hook.sock`), powered by the `packages/agent-watch` engine.

- **OpenCode needs no plugin** — `OpencodeWatch` attaches to your own v2 background service through `Service.discover` (never starts it).
- **Claude Code** hooks live in `~/.claude/settings.json`; **agy** uses named hooks (`SessionStart`, `PreInvocation`, `Stop`) plus a `PreToolUse` group for `run_command`.
- **Hermes** is supported read-only (its YAML is never parsed or rewritten).
- Your sessions show as `aw-` approvals/cards, answered on your own service. Yuri's own sessions (`metadata.yuri.owner`) are excluded so her runs stay silent.
- From the notch you can answer approvals (click or owner-only voice), type one line into any session, view Recent sessions and transcripts, and see per-agent status.

### Integrations (connectors hub)

One hub owns every connection, Keychain token, tool mode, and write approval. Each connector is connected once.

- **Consumers:** Gemini Live voice (direct fast path), Claude Code jobs (per-run `--mcp-config` + `approval_prompt`), Yuri's opencode (single `yuri` MCP server, own bearer per daemon process).
- **The calling session comes from `_meta`** — opencode stamps `params._meta["ai.opencode/sessionID"]` on every MCP call; the endpoint reads that first.
- **Platform tokens** live in the Keychain, never in `config.json`, temp MCP dirs, or logs.
- **uv/uvx is a user-installed prerequisite** for the Gmail/Calendar connector (Google server pinned at `workspace-mcp==2.1.0`).
- **Logos** are fetched by the daemon (not bundled), cached as data URIs in `~/.yuri/connectors/logos/` (30 days).

### Routines

Scheduled/one-off jobs created by voice (`create_routine`) or the Routines page.

- **Schedules:** `once` at a time, `daily` at a time (optional weekdays), `weekly` on a day at a time, `every N minutes` (floor 15 min).
- **Delivery:** `next greeting` (speak a short version at your first hello, details on dashboard), `right away` (speak now if voice is live, otherwise hold + notification), `quiet` (dashboard + activity only).
- **Runner:** at most 2 concurrent runs (rest queue FIFO), 10-minute cap per run with stall detection (3-minute silence → one retry, then fail).
- **Allow mode (`allowChanges`):** a per-run grant bound to the run's session id. Writes are auto-approved once per ask, logged as `auto-approved` with `refId` = run id, revoked on every terminal state. Shell always asks on screen. Turning allow mode on by voice needs an on-screen yes (`routine_allow_changes` card, `once` — never `always`).
- **Catch-up:** `once` fires late; `daily`/`weekly` catch up once for a slot still today; `every` collapses missed slots. A paused routine never catches up what it slept through.

### Specialists (team page)

Specialists are roles you (or Yuri) build on top of an agent. Each has a name, "good at" line, instructions, model + effort, permission level, folders, connectors, and skills.

- **Running:** a specialist run is a router job pinned to exactly that specialist's brain, model, and effort — no `ai.brain` walk, no tiers, no opencode last resort.
- **Permission levels:** `readonly` (edits denied by profile), `ask` (everything goes to Yuri's judgment), `edits` (adds a specialist grant: yes at once to edits inside its folders).
- **Yuri's judgment:** hard lines (immutable) → shipped rules → Yuri's tool-free judgment brain → you. Every decision is a `specialist_decisions` row, kept 90 days, reviewable on the Team → Decisions tab. Your verdicts (`wrong` / `always_fine`) become rules.
- **Connectors:** a specialist may use only the connectors in its list; enforced in the loopback endpoint.
- **Yuri manages the roster:** `create_specialist` / `update_specialist` / `retire_specialist`. Default level is read-only; raising to `edits` needs your on-screen yes (`specialist_rights` card). Every change is a `specialist_versions` row + Activity entry + "Changed by Yuri · Undo" line for 7 days.

### Activity & spend

- **Activity Log** — persisted in `activity_events` (7 days, pruned at start and hourly). Paging via `get_activity_page`; filters by kind/status/query; text search. Entries still running at startup are failed as "Yuri restarted before this finished."
- **Spend** — per-agent usage adapters, ledger + `SpendState`, daily-budget gate (`SpendGuard`, kv `spend_ack_day`). Over budget: a new think or `dispatch_subagent` job asks once with an `over_budget` card; a yes covers the rest of the local day. Routine runs and delegated jobs never ask.

### Memory & conversation thread

- **One continuous conversation** — all messages in a single `main` conversation. `messages` has `day` (local day key) and `archived`. `kv memory_extracted_until` is the extraction watermark.
- **Day compaction** — past days → summaries (≤ 1 text-model call per day, capped at 5/day, metered by quota). Days with no dialogue are archived with no call.
- **Period roll-ups** — week (`2026-W42`, ≤ 450 chars) and month (`2026-09`, ≤ 500) summaries written by the period roller, one at a time, only while the thinker is ready.
- **CONVERSATION SO FAR block** — bounded by 8,000 chars of summaries + 40,000 raw. With roll-ups, split into daily (2,000) + weekly (2,000) + monthly (4,000) shares.
- **Memory updates** come only from the newest compactable day. Overheard speech (`capturePassive`) is kept and searchable but never replayed in that block.

### Gemini quota — the dominant operational constraint

Free tier = **20 `generateContent` requests/day per model**. Mitigations already in place:

- **Model split** — wake-word, classifier, and memory use distinct models → separate daily buckets.
- **Fast path** — responds without any Gemini call when already engaged with the same speaker.
- **Circuit breaker** — on a 429, pauses wake-word/classifier calls for the suggested cooldown.
- **Fail-open** — when the classifier errors, Yuri responds anyway rather than going mute.
- **No retrying daily quota** — `withRetry` retries 503 only, not 429/per-day.
- **Day compaction is metered** — ≤ 1 call/day, capped at 5/day; a daily-quota 429 latches it off until the next local day.

The Live voice model (`gemini-3.1-flash-live-preview`) and embeddings (`gemini-embedding-001`) are separate buckets from the cheap flash models. The durable fix for quota exhaustion is **enabling billing** on the API key.

---

## Testing & verification

```bash
# All tests (vitest) across packages
pnpm -r test            # or: pnpm --filter @yuri/daemon test

# Typecheck everything
pnpm typecheck

# Build everything (catches integration/bundling issues unit tests miss)
pnpm build

# E2E suite (layers 0–1: no Gemini, no paid model, no network)
pnpm --filter @yuri/e2e e2e
# Opt-in live voice (real Gemini, 3 turns):
YURI_E2E_LIVE=1 pnpm --filter @yuri/e2e e2e:live
```

**Every change must pass typecheck + tests + build before it's considered done.** Unit tests live next to source as `*.test.ts` (vitest). Tested areas include memory stores, system-instruction assembly, task scheduler / stop-when predicates, approval grouping, activity paging, config resolution, and more.

Live tests are opt-in: `YURI_CLAUDE_IT=1` / `YURI_AGY_IT=1` (real binaries, cheapest models; run with `AGENT_WATCH_SKIP=1 ECC_GATEGUARD=off`). Unit tests never run real agents — they inject `spawn`.

For voice/screen/engagement behavior, do a manual end-to-end pass in the running app — typecheck/tests alone don't prove those.

---

## Troubleshooting

### A note on Gemini free-tier quota

Free-tier Gemini allows only **20 `generateContent` requests/day per model**. After that everything `429`s (`RESOURCE_EXHAUSTED`). Mitigations (model split, fast path, circuit breaker, fail-open) reduce usage but **cannot beat the daily cap**. The durable fix is **enabling billing** on the API key. Quota hits are surfaced as an on-screen toast.

### "Start Seeing" (screen share) does nothing

macOS requires **Screen Recording** permission (System Settings → Privacy & Security → Screen Recording) for the app (shown as "Electron" in dev). The daemon logs the permission status on startup; failures show an in-app error banner.

### Yuri asks who I am every session

Requires the speaker model to load and a name to be bound. If the downloaded model looks corrupt, delete `~/.yuri/models/speaker/` so it refetches. Once recognized, tell her your name and she'll call `remember_speaker` to persist it.

### MCP server won't connect

Check the transport matches the server: a `400` saying *"transport is set to sse, not streamable-http"* means the server is in SSE mode — either switch the server to streamable-http, or add it in Yuri as transport SSE.

### Thinker is "failed" or "version mismatch"

- **Failed (not installed / too old / not signed in):** install the agent, sign in, then use Settings → Her brain → Refresh (`get_thinker_models {force:true}`).
- **Version mismatch:** your opencode migrated its database past what Yuri's pinned version understands. The fix is a Yuri update (bump `OPENCODE_VERSION`), not a retry.

### A packaged app doesn't work from /Applications

Test from outside the repo: copy `Yuri.app/Contents/Resources/daemon` to `/tmp` and run it there. The daemon's externals resolve by walking up from `Resources/daemon/dist`, which works inside the repo but not from `/Applications`.

---

## Conventions

See [CLAUDE.md](./CLAUDE.md) for the full contributor/agent guide (build commands, code style, gotchas, and rules). In short:

- pnpm + Turborepo monorepo; workspace packages imported via their built `dist`.
- TypeScript everywhere; match surrounding style; comments explain *why*, not *what*.
- Rebuild a workspace package after editing it before the daemon will see changes.
- Verify with typecheck + tests + build before claiming done. Tests failing or skipped must be stated plainly.
- Contributions come in as pull requests against `main`, with commits signed off (`git commit -s`). See [CONTRIBUTING.md](CONTRIBUTING.md).
- Keep secrets out of the repo: API keys live in `.env` / `~/.yuri/config.json`, never committed.

