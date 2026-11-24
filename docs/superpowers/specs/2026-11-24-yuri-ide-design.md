# Yuri IDE — design

Date: 2026-11-24 · Branch: `feat/editor-mode` · Status: draft v2 for approval

## 1. Intent

The user wants **one app**. Today their project work happens outside Yuri: agent CLIs in iTerm, plus a
colleague's desktop app (below, "the reference app") that runs Claude Code / Codex sessions side by side
with an editor, git, PR and multi-agent tools. The reference app has no opencode support, and **opencode
and Claude Code are the user's main agents**, so it does not fit how they work.

**Yuri IDE** is a mode of Yuri. Switching into it **transforms the whole window** from Yuri's voice-first
interface into an IDE that has **every feature and the same UI as the reference app**. The only visual
differences are **Yuri's colours and type**, and **Yuri's avatar (orb / Mochi / Peach), small in the
bottom-right corner**: alive and reachable (talk or type to her) without being a distraction while the
user works. Yuri stays aware of the sessions running in the IDE.

**Reuse permission and naming.** The reference app's author agreed (confirmed by the user on 2026-11-24)
that Yuri may use its code directly. **Per the user, the reference app's name appears nowhere in Yuri:
not in code, comments, identifiers, env vars, file or folder names, tests, UI text, commit messages or
docs.** Everything is named `yuri-ide` / "Yuri IDE". Ported files carry no source header. The reference
app's source repo is not available to the user; we port from its shipped build: the main-process bundle
is readable (~18,700 lines, original module paths kept), the renderer is one minified file and is
**rebuilt to match its UI**, not ported. (The extracted build is kept outside the repo.)

## 2. Goals, non-goals, anti-goals

**Goal: parity plus three additions.** The finished Yuri IDE has every feature of the reference app,
laid out and behaving the same, with:

1. Yuri's colours, fonts and panel styling instead of the reference app's theme;
2. Yuri's avatar small in the bottom-right corner, with a compact way to talk/type to her;
3. **opencode** as a first-class agent next to Claude Code (plus a plain terminal), and Yuri awareness
   of IDE sessions (notch rows, awareness timeline, approval cards).

**Parity checklist** (the reference app's features, all kept):

- **Projects:** add/remove/reorder, groups with gradients, project colours and badges, home project,
  per-project package-manager override.
- **Worktrees:** list, create (with suggested names), remove, sync with git, `.worktreeinclude` copy,
  per-project setup and cleanup scripts.
- **Sessions:** create, rename (auto titles from transcripts), pin, reorder, archive / unarchive /
  delete archived, auto-archive after 5 days idle, session history browser; **chat view and terminal
  view** per session, switchable.
- **Chat:** send, queue + "send now", retract, interrupt, tool approvals, questions, plan approval with
  edits, permission modes (ask / accept-edits / plan / auto / full-access), model and effort pickers,
  background tasks (read / stop), context view, sign-in prompt.
- **Team mode:** built-in roles (orchestrator, planner, architect, builder, reviewer, tester) and custom
  roles per project; create a task with a brief; the lead hires, messages, interrupts and dismisses
  members; approval **gates**; pause / resume / cancel; task log.
- **Agent control tools** (served to IDE sessions as an MCP server): list / spawn / prompt / interrupt /
  move / rename / close sessions, read session output, worktree create/remove, terminals
  (create / write / read / interrupt / close / rename), notify the user.
- **Terminals and scripts:** plain terminals; project scripts detected for npm/pnpm/yarn/bun, Go,
  Gradle, Maven (build, run, test, clean…).
- **Editor:** file tree (create, rename, delete to Trash, copy, import, reveal in Finder), Monaco with
  TS/JSON/CSS/HTML workers, search in files (`rg`), symbol index, LSP (TypeScript, Go, Java) with
  diagnostics and auto-install of the servers.
- **Git:** status, stage / unstage / discard, commit with an AI-generated message, push / pull / fetch,
  branches and checkout, log and graph, per-commit files, file versions, diff, stash list / push / apply /
  pop / drop.
- **Pull requests** (via `gh`): find the PR for a session, details, diff, CI check logs, comments, line
  comments, reply / resolve threads, review, merge, write a PR brief.
- **History, plans, usage:** past transcripts per agent, agent plans, usage and plan limits.
- **Agent extensions:** installed skills / plugins / MCP servers per agent (delete, uninstall, update,
  remove), plugin marketplaces (list, add, remove, update, install, check for updates).
- **App:** zen mode, zoom, keyboard shortcuts (user-editable), desktop notifications, dock badge count,
  keep-awake while agents work, settings.

**Not carried over** (each replaced by Yuri's own, or out of scope):
- The reference app's **self-updater** (Yuri ships as one app with its own packaging).
- Its **root keep-awake helper** (it installs a sudoers entry and runs `pmset`): Yuri keeps the Mac
  awake with Electron's `powerSaveBlocker` only.
- Its **theme picker**: Yuri's colours replace it (Yuri is dark-only).
- **Codex as an agent**, until Yuri brings Codex back (it was removed from Yuri on 2026-11-24, PR #32).
  The adapter slot stays in the agent registry.

**Non-goals (for now):** learning from the user's decisions in the IDE (parked by the user; v1 emits
typed events so a later phase can subscribe); a light theme; Windows/Linux; running IDE sessions on
Yuri's private brain server or through `BrainRouter`.

**Anti-goals (failure even if it "works"):**
- The reference app's name showing up anywhere in Yuri.
- The avatar distracting: large, constantly animating, or covering editor content.
- The IDE costing Gemini quota: no new `generateContent` call; entering the IDE never starts the Live
  session.
- Two places asking for the same approval for one tool call.
- IDE sessions invisible to the notch / awareness, or hidden as "Yuri's own".
- Terminal output flooding the WebSocket or the renderer's 100-message outbox.
- Yuri's secrets reaching an agent child process (`YURI_*`, `GEMINI_*`, `GOOGLE_API_KEY`, daemon token).

## 3. Approaches considered

1. **Port the reference app's backend into Yuri's daemon (+ a session host), rebuild its UI in Yuri's
   renderer.** *(Chosen by the user.)* IDE sessions become the same objects the notch, approvals and
   awareness use; opencode reuses Yuri's client for the user's service; both windows see one state.
2. **Port into Electron main, as the reference app has it.** Fastest to a running build but gives Yuri
   two backends; the notch/approvals/awareness need a bridge and opencode is written from scratch.
3. **Fork the reference app, add opencode, theme it.** Dropped: still two apps.

## 4. The mode switch and the avatar

- **Two modes for the main window:** *Yuri* (today's voice-first shell: Rail, TopBar, Home, Stage, Dock,
  satellites) and *IDE*. Entering IDE mode **replaces the whole shell** with the IDE shell, which takes
  the full window. Nothing of the Yuri shell stays on screen except the avatar.
- **Switching:** a "Yuri IDE" entry in the Rail enters it; inside the IDE a Yuri button in the title bar
  and a keyboard shortcut (default `⌘⇧Y`, editable like other shortcuts) switch back. The last mode is
  remembered per window (localStorage) and restored on launch. The tray window is unaffected.
- **Voice carries over:** switching modes never stops or restarts the Live session; mic, mute, speaker
  and approvals keep working.
- **The avatar in IDE mode:** `<Avatar mode="mini"/>` (the notch/tray rendering path) in a ~56 px circle
  fixed bottom-right, above editor content, never covering the status bar. The stage-wide orb canvas is
  not mounted in IDE mode (its fade-to-background trail would show as a rectangle over panels).
  - **Calm when idle:** small and slow when nothing is happening; full motion only while she listens,
    speaks, works on a task, or needs the user (needs-you keeps its pulse).
  - **Click:** opens a compact Yuri panel above it (Connect / Disconnect voice, mute, a text box, her
    latest reply, pending Yuri cards). `Esc` or clicking outside closes it.
  - Respects reduced motion (one still frame).

## 5. Architecture

```
renderer (IDE shell)    ──ws:9600 JSON──►  daemon: apps/daemon/src/ide/
  sidebar · panes · panels                  store (SQLite) · git · worktrees · gh · fs · search (rg)
  Monaco · xterm · diff                     opencode adapter (user's service) · approvals broker
  mini avatar (bottom-right)                rows → DaemonAgentWatch → notch, awareness
                                               │ unix socket ~/.yuri/ide/host.sock (0600)
                                               ▼
                                          yuri-ide session host (detached, survives daemon restarts)
                                            pty-manager (node-pty) · Claude chat (Agent SDK) · status
                                            team orchestrator · agent-control socket
Electron main: folder picker, Trash, reveal in Finder, dock badge, keep-awake, notifications (small IPC);
               stops the host on app quit
```

### 5.1 The session host (why it exists)

The user works on the Yuri repo itself from the IDE. In dev the daemon restarts under `tsx watch` whenever
a daemon file changes, and a crash does the same in the packaged app; if sessions lived in the daemon, an
agent editing `apps/daemon/src` would kill every open session mid-turn. **Decided with the user: running
sessions survive a daemon restart.** Everything that is a live process runs in a small detached
**yuri-ide session host**:

- **Owns:** every PTY (node-pty), every Claude chat connection (Agent SDK `query()` and the `claude` child
  it spawns), their replay buffers (1 MB per PTY, the chat item log), pending chat approvals (the
  `canUseTool` promise lives here), the hook-event tail + status projection, the team orchestrator (it
  drives member PTYs and waits on their status), and the agent-control socket (5.6).
- **Does not own:** the store, git/fs/gh, opencode (its sessions live on the user's service and survive
  anything Yuri does), the WS link. The daemon is the host's only client.
- **Protocol:** newline-delimited JSON over a 0600 unix socket at `~/.yuri/ide/host.sock` (under the
  macOS 104-byte `sun_path` limit): requests `{id, op, args}` → `{id, ok, result|error}`, plus pushed
  events (pty data, chat events, status, approval requests, team events).
- **Reattach:** on (re)connect the daemon asks `snapshot` (live sessions, replay buffers, pending
  approvals, status, running team tasks), re-raises pending approvals with the same ids and re-broadcasts
  state; a turn in progress is not interrupted.
- **Ownership and lifetime:** `~/.yuri/ide/host.json` (0600: pid, socket, version, instance marker in its
  env), the same proof-before-reuse rule as Yuri's opencode server. A version mismatch replaces it
  (sessions reopen from `resumeId`). The daemon never stops it on its own shutdown; Electron main stops it
  on app quit; with no daemon connected for 30 minutes and nothing running it exits on its own.
- **Spawn:** detached, with Electron's / Node's `execPath` (`ELECTRON_RUN_AS_NODE=1` packaged), env
  stripped as in 5.9; its own esbuild entry `dist/yuri-ide-host.cjs`. In dev it runs without a file
  watcher.
- **If it dies:** sessions show as stopped and reopen from their saved `resumeId`; in-flight turns and
  scrollback are lost, and the UI says so once.

### 5.2 Daemon module `apps/daemon/src/ide/`

Ported from the reference app's main process with Electron removed and everything renamed to `ide`.

| Reference module | Yuri | Notes |
|---|---|---|
| state store (`state.json`) | `packages/memory-engine/src/ide-store.ts` | SQLite tables `ide_projects`, `ide_groups`, `ide_sessions`, `ide_terminals`, `ide_tasks`, `ide_task_members`, `ide_task_gates`, `ide_settings`; `addColumnIfMissing` pattern. |
| CLI adapter registry, run, shell | `ide/agents/registry.ts`, `shell.ts` | Adapter interface kept (`buildLaunchSpec`, `chat`, `history`, `features`, …). |
| Claude adapter | `ide/agents/claude/*` | chat (Agent SDK), launcher, history, plans, usage/limits, installed items, marketplace, commit message, rename, PR URLs. |
| — | `ide/agents/opencode/*` | **New** (5.4). |
| plain terminal adapter | `ide/agents/plain.ts` | |
| Codex adapter | — | Later, when Codex returns to Yuri. |
| chat manager, PTY manager, status | `ide/host/*` | In the session host. |
| team (orchestrator, roles, prompts, harness, log, skill watch) | `ide/host/team/*` | In the session host. |
| agent control (server + tools) | `ide/host/control/*` | In the session host (5.6). |
| git, worktree, worktree setup/sync, gitignore | `ide/git/*` | `execFile` only. |
| GitHub | `ide/github.ts` | `gh` CLI; user's own auth. |
| fs explorer, fs search, symbol index | `ide/fs.ts`, `search.ts`, `symbols.ts` | 5.9 for path rules; search via `rg` argv. |
| language providers (project scripts) | `ide/scripts/*` | npm/pnpm/yarn/bun, Go, Gradle, Maven. |
| LSP (manager, install, specs, connection) | `ide/lsp/*` | Servers installed under `~/.yuri/ide/lsp/`. |
| session titles, session archive | `ide/sessions/*` | |
| IPC handlers + channel table | `ide/ws-contract.ts` | 5.7. |
| hook plugin (hooks + bridge + control proxy) | `apps/daemon/resources/yuri-ide-events/` | Renamed; env `YURI_IDE_SESSION_ID`, `YURI_IDE_EVENTS_PATH`, `YURI_IDE_CONTROL_SOCK`. |

The reference app's user-data dir becomes `~/.yuri/ide/`. Code that needed a window (team mode,
terminal-case `spawn_session`, the single `webContents` broadcaster, renderer-triggered PTY spawn) is
reshaped around host-side "start session" entry points and the daemon's WS broadcaster.

### 5.3 Claude Code sessions

- **Chat view:** Agent SDK `query()` with an async-iterable inbox: `systemPrompt: preset claude_code`,
  `includePartialMessages`, `canUseTool` + `onElicitation` → 5.5, `resume` from the stored `resumeId`,
  `plugins` = the `yuri-ide-events` plugin, `settingSources` user + project + local (the SDK loads none
  by default, and the user's own config must apply). Executable from the user's login-shell PATH.
- **Terminal view:** `claude --plugin-dir <yuri-ide-events> [--resume <id>] [role flags]` in a PTY via
  the login shell.
- Either/or per session; switching retires the other side; continuity is the shared `resumeId`.
- Permission modes as the reference app: ask (default), accept-edits, plan, auto, full-access
  (`bypassPermissions`, labelled "runs everything without asking").
- Team members run Claude in a PTY with role flags, as the reference app does.

### 5.4 opencode sessions (new)

- **Server:** the user's own opencode v2 background service (`Service.discover`, as `OpencodeWatch`).
  Yuri never starts it; when it is down the IDE says how to start it and opencode is unavailable.
- **Create:** `session.create({ location: { directory }, title })` with no `metadata.yuri` and no
  `permissions` (the user's config applies). Recorded in `ide_sessions` with `adapterId: 'opencode'`.
- **Chat view:** `session.prompt`, `session.interrupt`, `message.list` for history, a dedicated
  `event.subscribe` for streaming (deltas, parts, execution events) filtered to IDE-owned sessions;
  model/agent pickers from the service.
- **Approvals and forms:** raised by the IDE's own broker from its subscription (5.5), so the IDE works
  whether or not the notch's agent watch is on; `OpencodeWatch` skips permissions/forms of IDE-owned
  session ids. Answers via `permission.reply` / `session.form.reply`.
- **Terminal view:** the user's `opencode` TUI on the same session (`opencode -s <id>`; attach flags
  against a running 2.x service verified in phase 1).
- **Feature mapping:** where the reference app's adapter features have an opencode equivalent (history,
  rename, models, usage, installed MCP servers) they are implemented; where not, the control is hidden for
  opencode sessions exactly as the reference app hides features an adapter lacks (`features` flags).
  Team roles stay Claude-only, as in the reference app.

### 5.5 Approvals

One IDE-owned broker for every chat-view session, independent of the notch's agent-watch settings.

- **Tool approvals** (Claude `canUseTool`, opencode `permission.asked`) render inline in the chat exactly
  as the reference app shows them, and also go on Yuri's **shared permission channel** with id prefix
  `ide-` (`who: <session name>`), routed in `handlePermissionReply` after `aw-` and before `yuri-`. First
  answer wins; the rest resolve. Grouping by IDE session, changed in all three places
  (`approval-groups.ts`, `notch/approval-batch.ts`, `approval-burst.ts` + the fixture).
- **Questions, plans and forms** are answered in the IDE only; the session's notch row shows "needs
  you".
- **No timeout** (as the reference app): a request waits until answered, interrupted or closed.
- **"Always allow"** is per session (SDK `destination: 'session'`).
- **Team gates** stay in the IDE's task view (as the reference app); a pending gate also marks the task's
  notch row "needs you".
- Terminal views: the TUI asks. Voice approval of `ide-` cards comes in the last phase.

### 5.6 Agent control server

The reference app's control server and its MCP proxy, renamed: a 0600 unix socket
`~/.yuri/ide/agent-control.sock` owned by the session host, the proxy shipped inside the
`yuri-ide-events` plugin, the caller identified only by `YURI_IDE_SESSION_ID` (set at spawn, never
model-supplied) and scoped to its own project tree, max 16 agent-created sessions per tree. Same tools as
the reference app.

### 5.7 Daemon ⇄ UI contract

A new family in `ide/ws-contract.ts` (`IDE_TYPES` + `handleIdeMessage`), one WS type per reference
channel, prefixed `ide_` (`projects:list` → `ide_projects_list`).
- `ide_state` broadcast (debounced 250 ms, join snapshot); requests carry `requestId` and replies go to
  the asking socket via `replyTo` (`this.send(ws, …)` broadcasts — not for replies).
- PTY data and chat events only to subscribed sockets, batched 16 ms, UTF-8 in JSON; PTY input never
  queued in the outbox (same exclusion as `video`).
- Every daemon→UI type gets a `useDaemonSocket.ts` case via a pure `applyIdeMessage`.
- Electron-only actions are renderer → main IPC.

### 5.8 Status events and Yuri's awareness

- The `yuri-ide-events` hook plugin is loaded per session, never installed into `~/.claude`; its hooks
  run `bridge.js` with `ELECTRON_RUN_AS_NODE=1 <execPath>` (no reliance on `node` on PATH). The host
  tails the events file into the status projection.
- IDE Claude sessions keep `AGENT_WATCH_SKIP=1`, so the user's notch hooks stay silent for them.
- IDE sessions are fed into `DaemonAgentWatch` as rows (`engine.external` extended, `source: 'ide'`):
  the notch lists them and awareness records started / needs you / done / error. opencode IDE sessions are
  deduped against `OpencodeWatch` by session id.
- `ide/events-bus.ts` emits typed events (`approval_decided`, `change_reverted`, `commit_made`,
  `review_comment`, `gate_decided`) with no subscriber yet (future learning).

### 5.9 Packaging and security

- `node-pty` and `@anthropic-ai/claude-agent-sdk` (exact versions) for the host entry; `node-pty`
  external, in `allowBuilds`, added to `stage-daemon-deps.mjs` `ROOTS` with its binary matching
  Electron's ABI, a `shouldDrop` exception for `prebuilds/`, `spawn-helper` kept executable; test the
  packaged daemon from outside the repo. Renderer deps (exact): `monaco-editor`, `@monaco-editor/react`,
  `@xterm/xterm` + addons, `dockview-react`.
- Child env: the user's env minus `YURI_*` (except `YURI_IDE_*`), `GEMINI_*`, `GOOGLE_API_KEY`,
  `YURI_DAEMON_TOKEN`.
- Writes only inside registered project roots and their worktrees; reads also allowed for an allowlist
  (`~/.claude/plans/**`, the agents' transcript dirs, `~/.yuri/ide/**`); "Import" copies a file the user
  picked into the project. git/gh/rg via `execFile` argv.

### 5.10 Import from the reference app

The user switches over without re-adding projects: Settings → **Import projects from file…** opens the
native file picker; the user selects the reference app's `state.json`. **The code never names or guesses
that path.** Read only, never modified. Imported: projects (name, path, colour, group, worktree parent and
branch, package-manager override, worktree setup/cleanup scripts), groups, sessions (name, cwd, adapter,
`resumeId`, view, pinned, archived), custom team roles. Skipped: home rows, terminals, tasks and team logs,
other settings. Sessions on an unavailable adapter (Codex) are imported and marked "not available yet";
projects whose folder no longer exists are skipped and listed. A malformed or unknown file is refused with
a plain message.

## 6. Phases (delivery order; "done" = full parity)

1. **Shell and sessions.** Mode switch + avatar + compact Yuri panel; session host with reattach;
   projects and groups; sessions (Claude Code, opencode, plain) in chat and terminal views; approvals;
   status events; notch/awareness rows; import; node-pty packaging proven in a packaged build.
2. **Editor.** File tree and file actions, Monaco, search in files, symbol index, LSP with diagnostics.
3. **Git and PRs.** Git panel (all of it, incl. graph, stash, AI commit message), worktrees with
   setup/cleanup scripts, PR features via `gh`, plain terminals and project scripts.
4. **Team mode and agent control.** Roles (built-in and custom), tasks, gates, the control server.
5. **The rest of parity.** History browser, plans, usage and limits, installed items and marketplaces,
   zen mode, zoom, editable shortcuts, notifications, dock badge, keep-awake, auto-archive, voice approval
   of `ide-` cards.
6. **Later.** Codex (with Codex's return to Yuri); learning from the user's decisions.

Each phase ends with typecheck → test → build for every touched package and a manual walk in
`docs/TESTING-yuri-ide.md`, compared screen by screen against the reference app.

## 7. Decided vs left to the builder

**Decided with the user:** one app; the IDE replaces the whole window and the avatar sits small in the
bottom-right, still reachable; every reference feature and the same UI, changing only Yuri's colours and
the avatar; opencode + Claude Code first; name `yuri-ide` / "Yuri IDE" and the reference app's name
nowhere in Yuri; backend in the daemon; code reuse with the author's permission; running sessions survive
daemon restarts (session host); import of the reference app's projects; learning parked.

**Calls made in this doc (to check):**
- Import via a file the user picks (keeps the name and path out of the code).
- Codex left for when it returns to Yuri.
- Avatar ~56 px, calm when idle; click opens a compact Yuri panel; `⌘⇧Y` to switch back; last mode
  remembered.
- No root keep-awake helper (`powerSaveBlocker` only); no self-updater; no theme picker.
- SQLite instead of a JSON state file; opencode on the user's own service only; tool approvals also on
  Yuri's shared channel (`ide-`), questions/plans/forms/gates in the IDE only; no approval timeout;
  "Always" per session; read allowlist outside project roots; host exits after 30 idle minutes.

**Left to the builder:** exact WS message names; whether the Agent SDK is bundled; opencode TUI attach
flags; node-pty version and its ABI route; how opencode maps onto each adapter feature flag.
