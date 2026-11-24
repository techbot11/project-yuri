# Yuri IDE — Phase 1 (shell and sessions) Implementation Plan

> **For agentic workers:** Execution is delegated: each task below is sent to the **opencode CLI** as a
> self-contained brief (`opencode run --format json --auto`, fix rounds on the same `--session`), and
> Claude reviews every result (diff, code quality, the task's acceptance checks) before the next task
> starts. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Switch Yuri's main window into a full-window IDE where the user creates projects and runs their
own Claude Code, opencode and plain-terminal sessions in chat and terminal views, with approvals, status,
notch/awareness rows, an import of existing projects, and Yuri's avatar small in the bottom-right corner.

**Architecture:** A new daemon module `apps/daemon/src/ide/` owns the store, the opencode adapter, the
approvals broker and a WebSocket contract; a detached **session host** (`apps/daemon/src/ide/host/`,
bundled as `dist/yuri-ide-host.cjs`) owns every PTY and Claude Agent SDK conversation so sessions survive
daemon restarts. The renderer gets an IDE shell (`components/ide/*`) that replaces the whole Yuri shell
in IDE mode and matches the reference app's layout, styled with Yuri's tokens.

**Tech Stack:** TypeScript, Node (Electron's in the packaged app), better-sqlite3, node-pty,
`@anthropic-ai/claude-agent-sdk`, `@opencode/client` (already pinned), React 19 + zustand, `@xterm/xterm`,
`dockview-react`, vitest.

**Spec:** `docs/superpowers/specs/2026-11-24-yuri-ide-design.md` (read §1–§5 and §6 phase 1 first).

**Reference build (outside the repo, read-only):** `~/Projects/yuri-ide-reference/`
- `app-out/main/index.js` — the reference app's main process, unminified; each original module is
  delimited by `//#region src/main/...` / `//#endregion`. Find one with
  `grep -n '^//#region src/main/pty-manager.ts' ~/Projects/yuri-ide-reference/app-out/main/index.js`.
- `app-out/preload/index.js` — its full IPC channel table (`var IpcChannel = {…}`).
- `app-out/renderer/assets/index-*.css` and `index-*.js` — its UI styles and (minified) UI code, for
  matching layout, spacing and behaviour.
- `plugins/` — its Claude hook plugin (the folder containing `.claude-plugin/plugin.json`) and its
  Codex bridge (ignore).
Port logic from these regions; **rename everything** (see Global Constraints).

## Global Constraints

- **Naming:** the reference app's name, author and bundle id appear nowhere in Yuri (code, comments,
  identifiers, env vars, file/folder names, tests, UI text, commit messages, docs). Use `yuri-ide`,
  `ide`, `Yuri IDE`. The reference's own env-var prefix becomes `YURI_IDE_`. Ported files get no source
  header. Gate (the forbidden words live outside the repo so the check never matches itself):
  `git grep -n -i -F -f ~/Projects/yuri-ide-reference/forbidden-names.txt` prints nothing.
- **Dependencies pinned exact** (no `^`/`~`): `node-pty@1.1.0`, `@anthropic-ai/claude-agent-sdk@0.3.311`
  (daemon); `@xterm/xterm@6.0.0`, `@xterm/addon-fit@0.11.0`, `@xterm/addon-search@0.16.0`,
  `@xterm/addon-web-links@0.12.0`, `dockview-react@6.3.0`, `marked@18.0.4`, `dompurify@3.4.5`
  (desktop-ui). Add with `pnpm --filter <pkg> add -E <name>@<version>`.
- **Verify before done (CLAUDE.md §1):** for each touched package `typecheck` → `test` → `build`; rebuild
  `@yuri/shared-types` / `@yuri/memory-engine` after editing them, before the daemon typechecks.
- **No new Gemini calls** (`generateContent`) anywhere; entering IDE mode never starts the Live session.
- **Child env** for every PTY/agent process the IDE starts: the user's env minus every `YURI_*` key except
  `YURI_IDE_*`, minus `GEMINI_*`, `GOOGLE_API_KEY`; keep `AGENT_WATCH_SKIP=1`.
- **Paths:** writes only inside a registered project root or one of its worktrees; git/rg/gh via
  `execFile` argv, never a shell string.
- **Socket paths** stay under 104 bytes; tests use `mkdtemp('/tmp/yide-')`.
- **Dark only;** colours only from Yuri's tokens in `apps/desktop-ui/src/renderer/styles/base.css`.
- **opencode briefs:** do not run `git commit`, `git push`, `git checkout`/`switch`, `rm -rf`, or touch
  files outside the task's file list; run the task's test command and report its output. Claude commits.
- **Commits:** Claude commits after each reviewed task **only if the user has okayed committing on
  `feat/editor-mode`** (CLAUDE.md §1.2); otherwise work stays uncommitted and the commit steps are skipped.

## Review Focus

1. **Daemon restarts mid-turn** (dev `tsx watch` reload): an open Claude chat and a running terminal keep
   going; the UI reattaches with scrollback and any pending approval still answerable. → Task 4 test
   `reattach after client reconnect returns live sessions, replay and pending approvals`; Task 10 test
   `host reconnect re-raises pending approvals with the same ids`.
2. **The user's opencode service is down, or stops mid-session:** opencode is shown unavailable with how to
   start it; existing opencode sessions read "service not running" instead of erroring; nothing crashes.
   → Task 8 test `service down: create refuses with ServiceUnavailable, prompts are refused, no throw from the event loop`.
3. **One approval answered in two places** (IDE chat and notch card): the agent receives exactly one
   answer, the other surface resolves. → Task 9 test `second reply for the same id is ignored and both
   surfaces get permission_resolved once`.
4. **Flooding output** (`yes`, `cat` of a huge file): WS messages are batched (≤ 1 per 16 ms per session),
   the replay buffer stays ≤ 1 MB, the renderer's outbox never queues PTY input. → Task 4 test
   `replay buffer is capped at 1 MiB keeping the newest bytes`; Task 10 test `pty data is batched per 16 ms
   window and only sent to subscribed sockets`; Task 13 test `ide_pty_input is never queued while the link is down`.
5. **A project folder that was moved or deleted:** starting a session in it is refused with "That folder
   no longer exists"; the project row stays and can be removed. → Task 10 test
   `start session in a missing folder fails with folder_missing and creates nothing`.

---

## File map

```
packages/shared-types/src/ide.ts                 IDE data types + WS message types (new)
packages/memory-engine/src/ide-store.ts          SQLite store for projects/groups/sessions/settings (new)
packages/memory-engine/src/db.ts                 + ide_* tables
apps/daemon/resources/yuri-ide-events/           Claude hook plugin (new; staged into the app)
apps/daemon/src/ide/
  env.ts                                         ideChildEnv
  paths.ts                                       ~/.yuri/ide layout, folder clamp
  plugin-dir.ts                                  resolveIdePluginDir (packaged vs workspace)
  host/protocol.ts                               host wire types + line codec
  host/server.ts                                 host socket server + op dispatch
  host/main.ts                                   host process entry (esbuild → dist/yuri-ide-host.cjs)
  host/pty-manager.ts, host/draft.ts             PTYs, replay, draft-aware submit
  host/events-tail.ts, host/status.ts            hook events file tail + status projection
  host/chat-manager.ts                           chat items/queue/approvals, 40 ms flush
  agents/types.ts, agents/registry.ts            adapter interface + registry
  agents/shell.ts                                login-shell launch helpers
  agents/plain.ts                                plain terminal adapter
  agents/claude/launcher.ts, agents/claude/chat.ts, agents/claude/history.ts
  agents/opencode/adapter.ts                     opencode on the user's service (daemon side)
  host-runtime.ts                                spawn / reuse / stop the host (ownership proof)
  host-client.ts                                 daemon ⇄ host socket client with reconnect
  approvals.ts                                   ide- approvals broker
  service.ts                                     IdeService: store + host + opencode + approvals
  ws-contract.ts                                 IDE_TYPES + handleIdeMessage + stream batching
  import.ts                                      import from a reference state file
  rows.ts                                        IDE sessions → NotchSession rows
apps/daemon/src/server.ts                        wiring
apps/daemon/src/notch/agent-watch.ts             external rows (source 'ide')
apps/desktop-ui/src/main/index.ts, src/preload/index.ts   ide-pick-folder, ide-pick-file, ide-reveal, ide-trash
apps/desktop-ui/src/renderer/
  stores/mode.ts, stores/ide.ts                  window mode; IDE state
  lib/ide-messages.ts, lib/ide-avatar.ts         applyIdeMessage; calm-avatar derivation
  components/ide/IdeShell.tsx, Sidebar.tsx, NewSessionDialog.tsx, ChatView.tsx, ChatComposer.tsx,
                 ApprovalCard.tsx, TerminalView.tsx, IdeAvatar.tsx, YuriPanel.tsx, ImportDialog.tsx
  styles/ide.css
docs/TESTING-yuri-ide.md                         manual walk (new)
```

---

### Task 1: Native deps, host bundle and packaging

**Files:**
- Modify: `apps/daemon/package.json` (deps; `build` also bundles the host; `build:e2e` likewise)
- Modify: `pnpm-workspace.yaml` (`allowBuilds`: `node-pty: true`)
- Modify: `apps/desktop-ui/scripts/stage-daemon-deps.mjs` (`ROOTS` + `node-pty`; `shouldDrop` keeps
  `node-pty/prebuilds/**`; keep `spawn-helper` mode 0755)
- Modify: the existing `shouldDrop` test file for the staging script
- Create: `apps/daemon/src/ide/host/main.ts` (placeholder entry: logs `yuri-ide-host ready` and exits 0)

**Interfaces:**
- Produces: `dist/yuri-ide-host.cjs` built next to `dist/index.cjs`; `node-pty` resolvable from the staged
  `Resources/daemon/node_modules`.

- [ ] **Step 1: Write the failing test** in the shouldDrop test file:

```js
it('keeps node-pty prebuilt binaries and spawn-helper', () => {
  expect(shouldDrop('node_modules/node-pty/prebuilds/darwin-arm64/pty.node')).toBe(false)
  expect(shouldDrop('node_modules/node-pty/prebuilds/darwin-arm64/spawn-helper')).toBe(false)
  expect(shouldDrop('node_modules/node-pty/prebuilds')).toBe(false)
})
```

- [ ] **Step 2: Run it** with the desktop-ui test command for that file → FAIL (prebuilds dropped).
- [ ] **Step 3: Implement** the `shouldDrop` exception for paths under `node-pty/prebuilds`, add `node-pty`
  to `ROOTS`; add deps `node-pty@1.1.0`, `@anthropic-ai/claude-agent-sdk@0.3.311` (exact) to
  `apps/daemon`; append `&& esbuild src/ide/host/main.ts --bundle --platform=node --target=node22
  --format=cjs --outfile=dist/yuri-ide-host.cjs --external:node-pty --external:better-sqlite3` to `build`
  (and the e2e equivalent into `dist-e2e/`); `allowBuilds: node-pty: true`.
  If node-pty 1.1.0 ships no darwin N-API prebuild, add it to `NATIVE` and fetch an Electron prebuild the
  way better-sqlite3 is fetched; say which route was needed in the report.
- [ ] **Step 4: Verify:** test passes; `pnpm install` has no `ERR_PNPM_IGNORED_BUILDS`;
  `pnpm --filter @yuri/daemon build` produces both bundles; `node apps/daemon/dist/yuri-ide-host.cjs`
  prints `yuri-ide-host ready`; and
  `ELECTRON_RUN_AS_NODE=1 node_modules/.bin/electron -e "require('node-pty').spawn('/bin/echo',['ok']).onData(d=>{process.stdout.write(d);process.exit(0)})"`
  prints `ok` (proves the Electron ABI).
- [ ] **Step 5: Commit** `build(ide): add node-pty and the Agent SDK, bundle the IDE session host`.

---

### Task 2: Shared IDE types and the SQLite store

**Files:**
- Create: `packages/shared-types/src/ide.ts`; export from `packages/shared-types/src/index.ts`
- Modify: `packages/memory-engine/src/db.ts` (tables in `migrate()`)
- Create: `packages/memory-engine/src/ide-store.ts`, `ide-store.test.ts`; export from `index.ts`

**Interfaces:**
- Produces (shared-types):
  ```ts
  export type IdeAdapterId = 'claude' | 'opencode' | 'plain'
  export type IdeView = 'chat' | 'terminal'
  export type IdePermissionMode = 'ask' | 'accept-edits' | 'plan' | 'auto' | 'full-access'
  export interface IdeGroup { id: string; name: string; gradient: string; order: number }
  export interface IdeProject { id: string; name: string; path: string; color: string; groupId: string | null;
    badge: string | null; parentProjectId: string | null; worktreeBranch: string | null;
    packageManager: 'npm' | 'pnpm' | 'yarn' | 'bun' | null; worktreeSetup: string | null;
    worktreeCleanup: string | null; order: number; createdAt: number }
  export interface IdeSession { id: string; projectId: string; name: string; cwd: string;
    adapterId: IdeAdapterId; view: IdeView; resumeId: string | null; extraArgs: string | null;
    pinned: boolean; nameSetByUser: boolean; order: number; createdAt: number;
    lastActiveAt: number | null; archivedAt: number | null }
  export interface IdeSettings { activeProjectId: string | null; activeSessionId: string | null;
    activeGroupId: string | null; defaultView: IdeView; chatDefaults: Partial<Record<IdeAdapterId,
    { permissionMode?: IdePermissionMode; model?: string; effort?: string }>> }
  export interface IdeState { projects: IdeProject[]; groups: IdeGroup[]; sessions: IdeSession[]; settings: IdeSettings }
  ```
- Produces (memory-engine): `class IdeStore { constructor(db: DB); state(): IdeState;
  addProject(p: Omit<IdeProject,'id'|'order'|'createdAt'>): IdeProject; updateProject(id, patch); removeProject(id): void
  (removes its sessions); reorderProjects(ids: string[]); addGroup / updateGroup / removeGroup (projects
  keep, groupId → null) / reorderGroups; addSession(s: Omit<IdeSession,'id'|'order'|'createdAt'|'pinned'|
  'nameSetByUser'|'lastActiveAt'|'archivedAt'>): IdeSession; updateSession(id, patch); removeSession(id);
  archiveSession(id, at) / unarchiveSession(id); reorderSessions(projectId, ids); setResumeId(id, resumeId);
  settings(): IdeSettings; updateSettings(patch) }`. Ids are `randomUUID().slice(0, 8)`.

- [ ] **Step 1: Write the failing tests** (`ide-store.test.ts`, in-memory DB the way other store tests open one, then `migrate`):
  - `addProject then state() lists it with order 0 and createdAt set`
  - `removeProject removes its sessions`
  - `removeGroup keeps its projects with groupId null`
  - `reorderSessions persists the given order within a project`
  - `archiveSession sets archivedAt; unarchiveSession clears it`
  - `migrate twice is idempotent` (`expect(() => migrate(db)).not.toThrow()`)
  - `settings() defaults to {defaultView:'chat', chatDefaults:{}} with null active ids`
- [ ] **Step 2: Run:** `pnpm --filter @yuri/memory-engine test ide-store` → FAIL.
- [ ] **Step 3: Implement** tables `ide_groups`, `ide_projects`, `ide_sessions`, `ide_settings`
  (`key TEXT PRIMARY KEY, value TEXT` JSON) with `CREATE TABLE IF NOT EXISTS`, then `IdeStore`
  (synchronous, no network/model deps). Booleans stored as 0/1.
- [ ] **Step 4: Verify:** tests pass; build both packages; daemon typecheck still passes.
- [ ] **Step 5: Commit** `feat(ide): add IDE types and the SQLite store`.

---

### Task 3: Host wire protocol, child env and paths

**Files:**
- Create: `apps/daemon/src/ide/host/protocol.ts`, `protocol.test.ts`
- Create: `apps/daemon/src/ide/env.ts`, `env.test.ts`
- Create: `apps/daemon/src/ide/paths.ts`, `paths.test.ts`
- Modify: `packages/shared-types/src/ide.ts` (the two types below)

**Interfaces:**
- Produces:
  ```ts
  // protocol.ts
  export type HostRequest = { id: number; op: string; args?: unknown }
  export type HostResponse = { id: number; ok: true; result?: unknown } | { id: number; ok: false; error: string; code?: string }
  export type HostEvent = { event: 'pty_data'; sessionId: string; data: string }
    | { event: 'pty_exit'; sessionId: string; code: number | null }
    | { event: 'chat'; sessionId: string; items: unknown[] }
    | { event: 'status'; sessionId: string; status: IdeSessionStatus }
    | { event: 'approval'; request: IdeApprovalRequest }
    | { event: 'approval_resolved'; id: string; reply: string }
    | { event: 'resume_id'; sessionId: string; resumeId: string }
  export class LineDecoder { push(chunk: string): unknown[] }   // splits on \n, keeps partial line, drops invalid JSON
  export const MAX_LINE = 1_048_576                              // longer lines are dropped
  export function encode(msg: object): string                    // JSON + '\n'
  // shared-types/ide.ts additions
  export interface IdeSessionStatus { working: boolean; awaitingInput: boolean; tool: string | null; lastEventAt: number }
  export interface IdeApprovalRequest { id: string; sessionId: string; kind: 'tool' | 'question' | 'plan' | 'elicitation';
    title: string; detail: string; input?: unknown; questions?: unknown; canAlways: boolean; createdAt: number }
  // env.ts
  export function ideChildEnv(base: NodeJS.ProcessEnv, own: Record<string, string>): NodeJS.ProcessEnv
  // paths.ts
  export const IDE_DIR: string            // ~/.yuri/ide
  export function idePaths(home?: string): { dir: string; hostSock: string; hostJson: string; eventsFile: string; lspDir: string }
  export function clampToRoot(root: string, p: string): string | null   // path.resolve, null when outside root
  ```
- [ ] **Step 1: Write the failing tests:**
  - protocol: `decoder joins split chunks into whole messages`; `decoder drops an invalid line and keeps
    going`; `decoder drops a line longer than MAX_LINE`.
  - env: `drops YURI_* except YURI_IDE_*, GEMINI_* and GOOGLE_API_KEY; keeps PATH; sets AGENT_WATCH_SKIP=1;
    own vars win`.
  - paths: `hostSock path is under 104 bytes for a 40-char home dir`; `clampToRoot rejects ../ escapes and
    sibling prefixes (/a/b vs /a/bc)`.
- [ ] **Step 2: Run** the three test files → FAIL.
- [ ] **Step 3: Implement** the three modules (no Electron, no I/O at import time).
- [ ] **Step 4: Verify:** tests pass; shared-types build; daemon typecheck.
- [ ] **Step 5: Commit** `feat(ide): host protocol, child env and paths`.

---

### Task 4: Session host — socket server, PTY manager, snapshot

**Files:**
- Create: `apps/daemon/src/ide/host/server.ts`, `server.test.ts`
- Create: `apps/daemon/src/ide/host/pty-manager.ts`, `pty-manager.test.ts`, `host/draft.ts`
- Modify: `apps/daemon/src/ide/host/main.ts` (start the server)
- Port from: reference regions `src/main/pty-manager.ts`, `src/main/pty/draft.ts`, `src/main/pty/launcher.ts`, `src/main/pty/ansi.ts`

**Interfaces:**
- Consumes: Task 3 protocol, `ideChildEnv`.
- Produces:
  ```ts
  export interface PtySpawn { (file: string, args: string[], opts: { cwd: string; env: NodeJS.ProcessEnv; cols: number; rows: number }): PtyLike }
  export interface PtyLike { pid: number; onData(cb: (d: string) => void): void; onExit(cb: (e: { exitCode: number }) => void): void;
    write(d: string): void; resize(c: number, r: number): void; kill(sig?: string): void }
  export class PtyManager {
    constructor(deps: { spawn: PtySpawn; emit: (e: HostEvent) => void; now?: () => number })
    start(sessionId: string, spec: { file: string; args: string[]; cwd: string; env: NodeJS.ProcessEnv; cols: number; rows: number }): void
    input(sessionId: string, data: string): void
    resize(sessionId: string, cols: number, rows: number): void
    submitPrompt(sessionId: string, text: string): void      // types around the user's draft (draft.ts)
    stop(sessionId: string): void                            // SIGTERM to the group, SIGKILL after 2 s
    replay(sessionId: string): string                        // ≤ 1 MiB, newest kept
    live(): string[]
  }
  export function startHostServer(opts: { sockPath: string; handlers: Record<string, (args: any) => unknown | Promise<unknown>>;
    onClientChange?: (connected: boolean) => void }): Promise<{ close(): Promise<void>; broadcast(e: HostEvent): void }>
  ```
  Host ops registered in `main.ts`: `ping` (→ `{ version }`), `pty.start`, `pty.input`, `pty.resize`, `pty.submit`, `pty.stop`,
  `snapshot` → `{ version: string; sessions: { id: string; kind: 'pty' | 'chat'; replay?: string }[]; approvals: IdeApprovalRequest[]; status: Record<string, IdeSessionStatus> }`.
  The socket file is chmod 0600; a second client replaces the first (only the daemon connects).
- [ ] **Step 1: Write the failing tests** (fake `PtySpawn`; real socket under `mkdtemp('/tmp/yide-')`):
  - `start then data is emitted as pty_data and kept for replay`
  - `replay buffer is capped at 1 MiB keeping the newest bytes`
  - `stop sends SIGTERM then SIGKILL after 2 s if still alive` (fake timers)
  - `exit emits pty_exit and removes the session from live()`
  - `server answers ping and unknown op with ok:false code unknown_op`
  - `socket file mode is 0600`
  - `reattach after client reconnect returns live sessions, replay and pending approvals` (connect, start a
    fake PTY, disconnect, reconnect, `snapshot` lists it with its replay)
- [ ] **Step 2: Run** → FAIL.
- [ ] **Step 3: Implement** by porting the reference PTY manager (drop Electron, the microphone prompt and
  the window broadcast; emit `HostEvent`s instead) and a `net.createServer` socket using the Task 3 codec.
- [ ] **Step 4: Verify:** tests pass; daemon typecheck; `pnpm --filter @yuri/daemon build`.
- [ ] **Step 5: Commit** `feat(ide): session host with PTY manager and reattach snapshot`.

---

### Task 5: Adapters — registry, shell launch, plain, Claude launcher

**Files:**
- Create: `apps/daemon/src/ide/agents/types.ts`, `registry.ts`, `shell.ts`, `plain.ts`, `claude/launcher.ts`, tests beside them
- Port from: `src/main/cli/registry.ts`, `src/main/cli/shell.ts`, `src/main/pty/launcher.ts`, `src/main/cli/plain/index.ts`, `src/main/cli/claude/launcher.ts`, `src/main/cli/claude/index.ts`

**Interfaces:**
- Produces:
  ```ts
  export interface IdeAdapterFeatures { chat: boolean; terminal: boolean; resume: boolean; history: boolean;
    models: boolean; permissionModes: boolean; teamRoles: boolean }
  export interface LaunchSpec { file: string; args: string[]; env: Record<string, string> }
  export interface IdeAdapter { id: IdeAdapterId; displayName: string; features: IdeAdapterFeatures;
    buildLaunchSpec(o: { sessionId: string; resumeId?: string | null; extraArgs?: string | null }): LaunchSpec }
  export function loginShellLaunch(command: string[], shell?: string): { file: string; args: string[] }  // $SHELL -i -l -c "exec …", each arg shell-quoted
  export const plainAdapter: IdeAdapter
  export function claudeAdapter(deps: { pluginDir: string; eventsPath: string; nodePath: string; packaged: boolean }): IdeAdapter
  export class IdeAdapterRegistry { register(a: IdeAdapter): void; get(id: IdeAdapterId): IdeAdapter | null; list(): IdeAdapter[] }
  ```
  Claude terminal argv: `claude --plugin-dir <pluginDir> [--resume <resumeId>] [extraArgs split on spaces]`;
  env `YURI_IDE_SESSION_ID`, `YURI_IDE_EVENTS_PATH`, `YURI_IDE_NODE=<nodePath>` (+ `ELECTRON_RUN_AS_NODE=1`
  when `packaged`), `CLAUDE_CODE_SESSIONEND_HOOKS_TIMEOUT_MS=5000`.
- [ ] **Step 1: Write the failing tests:**
  - `loginShellLaunch quotes args with spaces and single quotes`
  - `claude launch spec resumes with --resume and passes the plugin dir`
  - `claude launch spec rejects a resumeId that is not a UUID` (throws)
  - `claude launch spec sets ELECTRON_RUN_AS_NODE only when packaged`
  - `plain adapter has no chat and launches the login shell`
  - `registry lists adapters in registration order`
- [ ] **Step 2–4:** run → FAIL, port, run → PASS; typecheck.
- [ ] **Step 5: Commit** `feat(ide): adapter registry, plain and Claude terminal launchers`.

---

### Task 6: yuri-ide-events hook plugin, events tail, status projection

**Files:**
- Create: `apps/daemon/resources/yuri-ide-events/.claude-plugin/plugin.json`, `hooks/hooks.json`, `scripts/bridge.js`, `README.md`
- Create: `apps/daemon/src/ide/host/events-tail.ts`, `host/status.ts`, tests
- Create: `apps/daemon/src/ide/plugin-dir.ts` (`resolveIdePluginDir(): string`, packaged vs workspace, like `resolvePluginPath`)
- Modify: `apps/desktop-ui/scripts/stage-daemon-deps.mjs` (copy `resources/yuri-ide-events` to `Resources/daemon/yuri-ide-events`) and `electron-builder.config.js` if `extraResources` needs it
- Port from: the reference hook plugin under `~/Projects/yuri-ide-reference/plugins/` (hooks.json, scripts/bridge.js), `src/main/cli/claude/events.ts`, `src/main/control/status.ts`

**Interfaces:**
- Produces:
  ```ts
  export interface IdeAgentEvent { sessionId: string; event: string; ts: number; resumeId?: string; toolName?: string;
    toolUseId?: string; notificationType?: string; agentId?: string; skillName?: string }
  export class EventsTail { constructor(o: { path: string; onEvent(e: IdeAgentEvent): void }); start(): void; stop(): void }   // fs.watch + 20 ms debounce + byte cursor (reset if the file shrinks)
  export class StatusProjection { apply(e: IdeAgentEvent): IdeSessionStatus | null; snapshot(sessionId: string): IdeSessionStatus; clear(sessionId: string): void }
  ```
  hooks.json registers `bridge.js` for SessionStart, SessionEnd, UserPromptSubmit, PreToolUse, PostToolUse,
  PostToolUseFailure, PermissionRequest, PermissionDenied, SubagentStart, SubagentStop, Notification, Stop,
  StopFailure, PreCompact, PostCompact. The hook command is
  `"${YURI_IDE_NODE}" "${CLAUDE_PLUGIN_ROOT}/scripts/bridge.js"`. bridge.js is a no-op unless
  `YURI_IDE_SESSION_ID` and `YURI_IDE_EVENTS_PATH` are set. No control-server MCP entry yet (phase 4).
- [ ] **Step 1: Write the failing tests:**
  - `bridge appends one JSON line with event, sid, ts and tool for PreToolUse` (spawn `node bridge.js` with env + stdin JSON)
  - `bridge does nothing without YURI_IDE_SESSION_ID`
  - `tail delivers events appended after start, across split writes`
  - `tail restarts from 0 when the file shrinks`
  - `status: UserPromptSubmit → working; Notification permission_prompt → awaitingInput; Stop → idle`
  - `status: PostToolUse clears tool only for the matching toolUseId`
- [ ] **Step 2–4:** run → FAIL, port, run → PASS; daemon typecheck + build.
- [ ] **Step 5: Commit** `feat(ide): yuri-ide-events hook plugin and session status`.

---

### Task 7: Claude chat in the host (Agent SDK) and chat manager

**Files:**
- Create: `apps/daemon/src/ide/agents/claude/chat.ts`, `claude/history.ts`, `apps/daemon/src/ide/host/chat-manager.ts`, tests
- Modify: `apps/daemon/src/ide/host/main.ts` (register chat ops)
- Port from: `src/main/cli/claude/chat.ts`, `src/main/chat/chat-manager.ts`, `src/main/ipc/chat.ts`

**Interfaces:**
- Consumes: `IdeApprovalRequest`, `HostEvent`, the Claude adapter's plugin dir/env.
- Produces:
  ```ts
  export interface ChatConnection { send(text: string): void; interrupt(): Promise<void>; setPermissionMode(m: IdePermissionMode): Promise<void>;
    setModel(m: string | null): Promise<void>; setEffort(e: string | null): Promise<void>; listModels(): Promise<{ id: string; label: string }[]>;
    readContext(): Promise<unknown>; readTask(taskId: string): Promise<unknown>; stopTask(taskId: string): Promise<void>; close(): void }
  export function startClaudeChat(o: { sessionId: string; cwd: string; resumeId?: string | null; permissionMode: IdePermissionMode;
    model?: string | null; effort?: string | null; env: NodeJS.ProcessEnv; pluginDir: string; claudePath: string;
    query?: typeof import('@anthropic-ai/claude-agent-sdk').query;   // injected in tests
    onItem(item: ChatItem): void; onResumeId(id: string): void;
    requestApproval(r: Omit<IdeApprovalRequest, 'id' | 'createdAt'>): Promise<ApprovalAnswer> }): ChatConnection
  export type ApprovalAnswer = { behavior: 'allow'; updatedInput?: unknown; always?: boolean } | { behavior: 'deny'; message: string }
  export type ChatItem = { kind: 'user' | 'assistant' | 'thinking' | 'tool' | 'tool_result' | 'system' | 'error'; id: string; text?: string;
    tool?: string; input?: unknown; output?: string; partial?: boolean; at: number }   // also exported from shared-types/ide.ts
  export class ChatManager { constructor(d: { emit(e: HostEvent): void; flushMs?: number });
    open(sessionId: string, start: () => ChatConnection): void; send(sessionId: string, text: string): void;
    queue(sessionId: string, text: string): string; sendNow(sessionId: string, queuedId: string): void; removeQueued(sessionId: string, queuedId: string): void;
    retract(sessionId: string): boolean; respond(approvalId: string, a: ApprovalAnswer): boolean;
    pendingApprovals(): IdeApprovalRequest[]; items(sessionId: string): ChatItem[]; close(sessionId: string): void }
  ```
  SDK options: `systemPrompt: { type: 'preset', preset: 'claude_code' }`, `includePartialMessages: true`,
  `settingSources: ['user', 'project', 'local']`, `plugins: [{ type: 'local', path: pluginDir }]`,
  `pathToClaudeCodeExecutable: claudePath`, permission-mode mapping ask→`default`, accept-edits→`acceptEdits`,
  plan→`plan`, auto→`auto`, full-access→`bypassPermissions` (+ `allowDangerouslySkipPermissions: true` only then).
  "Always" answers return `updatedPermissions` with `destination: 'session'`. Approval ids are `ide-` + 12 hex.
  Pending approvals have **no timeout**; `close()` resolves them as deny "Session closed".
- [ ] **Step 1: Write the failing tests** (inject a fake `query` that yields scripted SDK messages and calls `canUseTool`):
  - `assistant partial deltas stream as one item updated in place, then finalized`
  - `canUseTool raises an approval event with an ide- id and kind tool; allow resolves the tool call`
  - `AskUserQuestion is raised as kind question; ExitPlanMode as kind plan with the plan text`
  - `always allow returns updatedPermissions with destination session`
  - `queue + sendNow delivers the queued text next; removeQueued drops it`
  - `close resolves pending approvals as deny and emits approval_resolved`
  - `items are flushed at most once per 40 ms per session` (fake timers)
  - `system init message reports the resume id via onResumeId`
- [ ] **Step 2–4:** run → FAIL, port, run → PASS; typecheck; build.
- [ ] **Step 5: Commit** `feat(ide): Claude chat sessions on the Agent SDK in the session host`.

---

### Task 8: opencode adapter on the user's service

**Files:**
- Create: `apps/daemon/src/ide/agents/opencode/adapter.ts`, `adapter.test.ts`
- Modify: `apps/daemon/src/notch/opencode-watch.ts` (`skipSessions(ids: ReadonlySet<string>)`: permissions and forms of these ids are not raised) and its test file
- Reuse: the discovery and client construction already in `notch/opencode-watch.ts` (`Service.discover`, `OpenCode.make`); extract a shared `connectUserService()` if needed rather than duplicating it.

**Interfaces:**
- Produces:
  ```ts
  export class ServiceUnavailable extends Error {}
  export type IdeDaemonEvent = { event: 'opencode_permission'; sessionId: string; nativeId: string; title: string; detail: string }
    | { event: 'opencode_form'; sessionId: string; nativeId: string; questions: unknown }
    | { event: 'opencode_available'; available: boolean }
    | { event: 'chat'; sessionId: string; items: ChatItem[] }
  export class OpencodeIdeAdapter {
    constructor(d: { connect(): Promise<UserServiceClient | null>; emit(e: IdeDaemonEvent): void; now?: () => number })
    available(): Promise<boolean>
    create(o: { directory: string; title: string }): Promise<{ resumeId: string }>         // no metadata.yuri, no permissions
    prompt(resumeId: string, text: string): Promise<void>
    interrupt(resumeId: string): Promise<void>
    history(resumeId: string): Promise<ChatItem[]>
    listModels(): Promise<{ id: string; label: string }[]>
    owns(map: ReadonlyMap<string, string>): void                 // opencode session id → IDE session id
    replyPermission(nativeId: string, reply: 'once' | 'always' | 'reject'): Promise<boolean>
    replyForm(nativeId: string, answers: string[][]): Promise<boolean>
    start(): void; stop(): void                                   // event.subscribe loop with 2 s → 30 s backoff
  }
  ```
  `UserServiceClient` is the `@opencode/client` client type `OpencodeWatch` already uses. Streaming maps text
  deltas and parts to `chat` events for owned sessions only (keyed by the IDE session id).
  Also produce `export function opencodeAdapter(): IdeAdapter` (Task 5 interface; `features` chat/terminal/
  resume/history/models true, permissionModes and teamRoles false) whose terminal `buildLaunchSpec` runs the
  user's `opencode` on the session via `loginShellLaunch(['opencode', '-s', resumeId])`. Verify against the
  installed opencode 2.x that this attaches to the running background service rather than starting a private
  server; if it needs a flag (for example `--server <url>`), use the service URL from discovery and record it.
- [ ] **Step 1: Write the failing tests** (fake client):
  - `create sends location.directory and title, and no metadata or permissions`
  - `deltas for an owned session stream as chat items; other sessions are ignored`
  - `permission.asked for an owned session emits opencode_permission`
  - `service down: create refuses with ServiceUnavailable, prompts are refused, no throw from the event loop`
  - `opencode terminal launch spec runs opencode -s <resumeId> through the login shell`
  - in the OpencodeWatch test file: `a permission for a skipped session id raises no aw- card`
- [ ] **Step 2–4:** run → FAIL, implement, run → PASS; typecheck.
- [ ] **Step 5: Commit** `feat(ide): opencode sessions on the user's own service`.

---

### Task 9: IDE approvals broker and the `ide-` channel route

**Files:**
- Create: `apps/daemon/src/ide/approvals.ts`, `approvals.test.ts`
- Modify: `apps/desktop-ui/src/renderer/lib/approval-group-keys.fixture.ts` (+ an `ide-` case; the grouping code needs no change because IDE cards carry `who` + `sessionId`)

**Interfaces:**
- Produces:
  ```ts
  export const isIdeId = (id: string): boolean => id.startsWith('ide-')
  export class IdeApprovals {
    constructor(d: { broadcast(m: object): void; answerHost(id: string, a: ApprovalAnswer): Promise<boolean>;
      answerOpencode(nativeId: string, reply: 'once' | 'always' | 'reject'): Promise<boolean>; sessionName(sessionId: string): string })
    raise(r: IdeApprovalRequest, origin: { kind: 'host' } | { kind: 'opencode'; nativeId: string }): void
      // kind 'tool' → also permission_request {id, who, sessionId, title, detail, canAlways}; every kind → ide_approval {request}
    reply(id: string, reply: 'once' | 'always' | 'reject'): Promise<void>
    respond(id: string, a: ApprovalAnswer): Promise<void>        // from the IDE UI (questions/plans carry answers)
    resolved(id: string, reply: string): void                    // from the host / opencode; broadcasts permission_resolved + ide_approval_resolved once
    pending(): IdeApprovalRequest[]
  }
  ```
- [ ] **Step 1: Write the failing tests:**
  - `a tool approval is broadcast as permission_request with who = session name and sessionId`
  - `a question is sent as ide_approval only, not on the permission channel`
  - `second reply for the same id is ignored and both surfaces get permission_resolved once`
  - `reply always on a host approval sends behavior allow with always true`
  - `opencode-origin approval answers through answerOpencode with the native id`
  - fixture: `ide- cards group per IDE session` (both the renderer and daemon grouping tests read the fixture)
- [ ] **Step 2–4:** run → FAIL, implement, run → PASS (daemon + desktop-ui tests).
- [ ] **Step 5: Commit** `feat(ide): approvals on the shared permission channel with ide- ids`.

---

### Task 10: Host runtime, host client, IdeService and the WS contract

**Files:**
- Create: `apps/daemon/src/ide/host-runtime.ts`, `host-client.ts`, `service.ts`, `ws-contract.ts`, tests
- Modify: `apps/daemon/src/server.ts` (construct `IdeService` after the DB; call `handleIdeMessage` in `handleMessage` alongside the routine/specialist families; `ide_state` in the join snapshot; `streams.unsubscribeAll(ws)` on socket close; on shutdown close the host **client** — never stop the host; in `handlePermissionReply`, right after the `isWatchedId` branch, `if (isIdeId(id)) { await this.ide.replyApproval(id, reply); return }`; include IDE pending tool approvals in `permission_snapshot`)
- Modify: `apps/daemon/src/ide/host/main.ts` (exit after 30 idle minutes with no client and no live session)

**Interfaces:**
- Consumes: Tasks 2–9.
- Produces:
  ```ts
  // host-runtime.ts
  export function ensureHost(d: { paths: ReturnType<typeof idePaths>; version: string; execPath: string; hostScript: string; packaged: boolean;
    spawn?: typeof import('node:child_process').spawn; ping?(sock: string): Promise<{ version: string } | null> }): Promise<{ sockPath: string; reused: boolean }>
    // reuse only when host.json's pid is alive, its env carries our instance marker, and ping returns the same version; else stop it and spawn detached
  // host-client.ts
  export class HostClient { constructor(d: { sockPath: string; onEvent(e: HostEvent): void; onReconnect(): void });
    connect(): Promise<void>; request<T>(op: string, args?: unknown): Promise<T>; close(): void }   // reconnects 0.5 s → 5 s; requests while down reject with code host_down
  // service.ts
  export class IdeService {
    constructor(d: { store: IdeStore; host: HostClient; opencode: OpencodeIdeAdapter; approvals: IdeApprovals; adapters: IdeAdapterRegistry;
      broadcast(m: object): void; exists(p: string): boolean })
    state(): IdeState
    addProject(path: string, name?: string): IdeProject
    startSession(o: { projectId: string; adapterId: IdeAdapterId; view?: IdeView; name?: string }): Promise<IdeSession>  // errors: folder_missing, adapter_unavailable
    resumeSession(id: string): Promise<void>; setView(id: string, v: IdeView): Promise<void>; stopSession(id: string): Promise<void>
    replyApproval(id: string, reply: 'once' | 'always' | 'reject'): Promise<void>
    onHostReconnect(): Promise<void>      // snapshot → re-raise approvals (same ids), refresh statuses, re-broadcast
  }
  // ws-contract.ts
  export const IDE_TYPES: ReadonlySet<string>
  export function handleIdeMessage(svc: IdeService, streams: IdeStreams, ws: unknown, payload: any, reply: (m: object) => void): boolean
  export class IdeStreams { subscribe(ws: unknown, sessionId: string): void; unsubscribe(ws: unknown, sessionId: string): void; unsubscribeAll(ws: unknown): void;
    push(sessionId: string, kind: 'pty' | 'chat', data: unknown): void }   // batches per session every 16 ms, only to subscribers
  ```
  WS types, UI → daemon (each with `requestId`, answered `ide_result {requestId, ok, error?, data?}` to the asker only):
  `ide_projects_add {path, name?}`, `ide_projects_update {id, patch}`, `ide_projects_remove {id}`, `ide_projects_reorder {ids}`,
  `ide_groups_create|update|remove|reorder`, `ide_sessions_create {projectId, adapterId, view?, name?}`,
  `ide_sessions_rename|remove|reorder|set_pinned|archive|unarchive`, `ide_sessions_set_view {id, view}`,
  `ide_subscribe {sessionId}`, `ide_unsubscribe {sessionId}`, `ide_pty_input {sessionId, data}` (no reply),
  `ide_pty_resize {sessionId, cols, rows}` (no reply), `ide_chat_send|queue|send_now|queue_remove|retract|interrupt {sessionId, …}`,
  `ide_chat_set_permission_mode|set_model|set_effort {sessionId, value}`, `ide_chat_models {sessionId}`,
  `ide_approval_respond {id, answer}`, `ide_settings_update {patch}`, `ide_import {path}` (Task 17).
  Daemon → UI: `ide_state` (broadcast, debounced 250 ms, and in the join snapshot), `ide_pty {sessionId, data}` and
  `ide_chat {sessionId, items}` (subscribers only), `ide_status {sessionId, status}`, `ide_approval {request}` /
  `ide_approval_resolved {id}` (broadcast), `ide_opencode {available}` (broadcast).
- [ ] **Step 1: Write the failing tests:**
  - `ensureHost reuses a live host that answers ping with the same version`; `replaces a host with another version`;
    `spawns detached with ELECTRON_RUN_AS_NODE=1 when packaged`
  - `host client requests while down reject with host_down; reconnect fires onReconnect`
  - `start session in a missing folder fails with folder_missing and creates nothing`
  - `startSession claude terminal starts a PTY in the host with the claude launch spec`
  - `pty data is batched per 16 ms window and only sent to subscribed sockets`
  - `unknown ide_ type is ignored; non-ide types return false`
  - `host reconnect re-raises pending approvals with the same ids`
  - `replies go to the asking socket only (reply), state goes to broadcast`
- [ ] **Step 2–4:** run → FAIL, implement, run → PASS; full daemon test suite; build.
- [ ] **Step 5: Commit** `feat(ide): IDE service, host runtime and WebSocket contract`.

---

### Task 11: IDE sessions in the notch and awareness

**Files:**
- Create: `apps/daemon/src/ide/rows.ts`, `rows.test.ts`
- Modify: `apps/daemon/src/notch/agent-watch.ts` (`setExternalRows(source: 'ide', rows: NotchSession[])` merged into the `agent_sessions_state` broadcast, `current()` and the `AgentForward` diff; dedupe opencode rows by `sessionId`, the IDE row wins) and its tests
- Modify: `packages/agent-watch/src/types.ts` (`NotchSession.source` gains `'ide'`); the renderer shows such rows as user sessions with `where: 'Yuri IDE'`, and clicking one switches the main window to IDE mode on that session

**Interfaces:**
- Produces: `export function ideRows(state: IdeState, status: Record<string, IdeSessionStatus>, pending: IdeApprovalRequest[]): NotchSession[]`
  (`id: 'ide:' + session.id`, `source: 'ide'`, `where: 'Yuri IDE'`, state working/asks/idle from status + pending).
- [ ] **Step 1: Write the failing tests:**
  - `a working session maps to state working with the tool as activity`
  - `a session with a pending approval maps to asks with the request in pending`
  - `archived sessions are not listed`
  - agent-watch: `external ide rows appear in agent_sessions_state and in current()`; `an opencode row with the same
    sessionId is replaced by the IDE row`; `awareness gets a started row once per IDE session`
- [ ] **Step 2–4:** run → FAIL, implement, run → PASS; build `@yuri/agent-watch` before the daemon.
- [ ] **Step 5: Commit** `feat(ide): IDE sessions in the notch and awareness timeline`.

---

### Task 12: Renderer — mode switch, IDE shell frame, avatar corner, compact Yuri panel

**Files:**
- Create: `apps/desktop-ui/src/renderer/stores/mode.ts`, `lib/ide-avatar.ts` (+ tests), `components/ide/IdeShell.tsx`, `IdeAvatar.tsx`, `YuriPanel.tsx`, `styles/ide.css`
- Modify: `components/Dashboard.tsx` (render `<IdeShell/>` instead of `.shell` when mode is `ide`), `components/shell/Rail.tsx` (a "Yuri IDE" entry that calls `setMode('ide')`), `index.css` (import `styles/ide.css`)
- Reference: the reference UI's overall frame (title bar, left sidebar, centre panes, right panel, status bar) from `app-out/renderer/assets/index-*.css`.

**Interfaces:**
- Produces:
  ```ts
  // stores/mode.ts — localStorage key 'yuri_window_mode', every storage access in try/catch
  export type WindowMode = 'yuri' | 'ide'
  export const useModeStore: UseBoundStore<StoreApi<{ mode: WindowMode; setMode(m: WindowMode): void; toggle(): void }>>
  // lib/ide-avatar.ts
  export function avatarCalm(p: { listening: boolean; speaking: boolean; working: boolean; needsYou: boolean }): boolean   // true only when all are false
  ```
  `IdeAvatar`: a 56 px circle fixed `right: 16px; bottom: 32px` (above the 24 px status bar), rendering
  `<Avatar mode="mini"/>`; when `avatarCalm` is true the wrapper gets `data-calm` (opacity .85 and slower
  motion via a CSS variable the mini Orb/Mochi loop reads; one still frame under reduced motion).
  Click toggles `YuriPanel` (Connect/Disconnect, mute via `setMicMutedShared`, a text box using the existing
  typed-message path, her latest reply, pending Yuri cards); `Esc` or an outside click closes it.
  `⌘⇧Y` toggles the mode from either shell (one `keydown` listener in `Dashboard`). Switching modes never
  sends `start_session` / `stop_session`.
- [ ] **Step 1: Write the failing tests:**
  - `mode defaults to yuri, persists ide, survives a throwing localStorage`
  - `avatarCalm is true only when nothing is active; needsYou alone makes it not calm`
- [ ] **Step 2–4:** run → FAIL, implement, run → PASS; `pnpm --filter @yuri/desktop-ui typecheck` (web + node) and build.
- [ ] **Step 5: Manual check** (Claude, recorded in `docs/TESTING-yuri-ide.md`): Rail → Yuri IDE replaces the whole
  window; the avatar sits bottom-right, animates while speaking and is calm otherwise; ⌘⇧Y returns; voice keeps running.
- [ ] **Step 6: Commit** `feat(ide): window mode switch, IDE frame and corner avatar`.

---

### Task 13: Renderer — IDE store and socket handling

**Files:**
- Create: `apps/desktop-ui/src/renderer/stores/ide.ts`, `lib/ide-messages.ts`, `lib/ide-messages.test.ts`, `lib/ide-request.ts`, `lib/ide-terminal-bus.ts`
- Modify: `hooks/useDaemonSocket.ts` (one `case` path delegating `ide_*` types to `applyIdeMessage`; outbox exclusion for `ide_pty_input` and `ide_pty_resize` next to `video`)

**Interfaces:**
- Produces: `export function applyIdeMessage(store: IdeStoreApi, bus: IdeTerminalBus, msg: { type: string } & Record<string, unknown>): boolean`;
  `useIdeStore` state `{ state: IdeState | null; status: Record<string, IdeSessionStatus>; chat: Record<string, ChatItem[]>;
  approvals: IdeApprovalRequest[]; opencodeAvailable: boolean }`; `ideRequest<T>(type: string, payload: object): Promise<T>`
  (adds `requestId`, resolves on the matching `ide_result`, rejects on `ok:false` or after 30 s);
  `IdeTerminalBus { write(sessionId: string, data: string): void; on(sessionId: string, cb: (d: string) => void): () => void }`
  — terminal bytes never go into zustand.
- [ ] **Step 1: Write the failing tests:**
  - `ide_state replaces state`; `ide_chat merges items by id`; `ide_approval then ide_approval_resolved removes it`
  - `ide_pty goes to the terminal bus, not the store`
  - `ide_pty_input is never queued while the link is down` (outbox unit test)
  - `ideRequest rejects with the error of an ok:false ide_result`
- [ ] **Step 2–4:** run → FAIL, implement, run → PASS; typecheck.
- [ ] **Step 5: Commit** `feat(ide): renderer IDE store and socket messages`.

---

### Task 14: Renderer — sidebar, projects, groups, new-session dialog; Electron pickers

**Files:**
- Create: `components/ide/Sidebar.tsx`, `NewSessionDialog.tsx`, `lib/ide-sidebar.ts` (+ test)
- Modify: `apps/desktop-ui/src/main/index.ts` (`ipcMain.handle('ide-pick-folder')`, `'ide-pick-file'`, `'ide-reveal'`, `'ide-trash'`), `src/preload/index.ts` (expose `pickFolder`, `pickFile`, `reveal`, `trash` under `window.yuri.ide`), the renderer's `window.yuri` type
- Reference: sidebar layout, group headers with gradients, project rows, session rows with status rings, pinned on top, archived hidden.

**Interfaces:**
- Produces: `export function sidebarModel(state: IdeState, status: Record<string, IdeSessionStatus>, approvals: IdeApprovalRequest[]): SidebarGroup[]`
  where `SidebarGroup = { group: IdeGroup | null; projects: { project: IdeProject; sessions: { session: IdeSession; ring: 'working' | 'needs-you' | 'idle' }[] }[] }`
  (groups by `order`, ungrouped last; sessions pinned first, then `order`; archived excluded).
  New-session dialog: agent picker (Claude Code / opencode — disabled with "Start opencode to use it here" when
  unavailable / Terminal), view (chat or terminal, default `settings.defaultView`), optional name.
- [ ] **Step 1: Write the failing tests** for `sidebarModel`: `groups by order with ungrouped last`;
  `pinned sessions first`; `archived excluded`; `a pending approval makes the ring needs-you`.
- [ ] **Step 2–4:** run → FAIL, implement, run → PASS; typecheck (web + node); build.
- [ ] **Step 5: Manual check** (Claude) — add a project with the folder picker; create a Claude terminal session; it appears with a ring.
- [ ] **Step 6: Commit** `feat(ide): sidebar, projects, groups and new sessions`.

---

### Task 15: Renderer — chat view, composer, approvals, pickers

**Files:**
- Create: `components/ide/ChatView.tsx`, `ChatComposer.tsx`, `ApprovalCard.tsx`, `lib/ide-chat.ts` (+ test)
- Reference: chat item rendering (user, assistant markdown via `marked` + `dompurify`, collapsible thinking, tool
  cards with input/result), the composer (queue chips with "send now"/remove, retract last), the permission-mode,
  model and effort pickers, inline approval/question/plan cards.

**Interfaces:**
- Produces: `export function chatRows(items: ChatItem[]): ChatRow[]` (pairs tool + tool_result by id, merges partial
  assistant deltas); `export function approvalActions(r: IdeApprovalRequest): ('once' | 'always' | 'reject')[]` (no
  `always` when `canAlways` is false). Plan approval lets the user edit the plan text before approving
  (`ide_approval_respond {id, answer: {behavior: 'allow', updatedInput: {plan}}}`).
- [ ] **Step 1: Write the failing tests:** `tool and its result render as one row`; `partial assistant
  deltas merge into one row`; `approvalActions omits always when canAlways is false`; `markdown is
  sanitized (a <script> in assistant text is removed)`.
- [ ] **Step 2–4:** run → FAIL, implement, run → PASS; typecheck; build.
- [ ] **Step 5: Manual check** (Claude) — a Claude chat: send, stream, approve a Bash call inline, answer another
  approval from the notch (resolves in both), queue + send now, switch the permission mode.
- [ ] **Step 6: Commit** `feat(ide): chat view with approvals and pickers`.

---

### Task 16: Renderer — terminal view and chat ⇄ terminal switch

**Files:**
- Create: `components/ide/TerminalView.tsx`, `lib/ide-terminal-theme.ts` (+ test)
- Reference: xterm options and addons (fit, search, web-links), the view toggle in the session header.

**Interfaces:**
- Produces: `export function terminalTheme(tokens: Record<string, string>): ITheme` (background `--bg`, foreground `--ink`,
  cursor `--acc`, selection from `--line2`; a fixed ANSI colour table); `TerminalView` subscribes on mount
  (`ide_subscribe`), writes the replay and then live data from `IdeTerminalBus`, sends input/resize unbatched,
  unsubscribes on unmount.
- [ ] **Step 1: Write the failing test:** `terminalTheme maps Yuri tokens and never returns undefined colours`.
- [ ] **Step 2–4:** run → FAIL, implement, run → PASS; typecheck; build.
- [ ] **Step 5: Manual check** (Claude) — run `yes | head -200000` in a terminal session: the UI stays responsive and
  voice is unaffected; switch the session to chat and back (it resumes the same Claude conversation).
- [ ] **Step 6: Commit** `feat(ide): terminal view and view switching`.

---

### Task 17: Import projects from a file

**Files:**
- Create: `apps/daemon/src/ide/import.ts`, `import.test.ts`, `apps/daemon/src/ide/__fixtures__/reference-state.json` (synthetic: made-up paths and ids)
- Create: `apps/desktop-ui/src/renderer/components/ide/ImportDialog.tsx` (IDE settings entry "Import projects from file…" → `window.yuri.ide.pickFile()` → `ide_import {path}` → summary)

**Interfaces:**
- Produces: `export function importReferenceState(raw: unknown, store: IdeStore, exists: (p: string) => boolean):
  { projects: number; groups: number; sessions: number; skipped: { path: string; reason: 'missing' | 'duplicate' }[]; unavailable: number }`
  — accepts `{ projects: [...], groups: [...], sessions: [...], settings?: {...} }` with the fields listed in spec §5.10;
  skips `isHome` projects, terminals and tasks; stores `adapterId: 'codex'` sessions but counts them unavailable;
  refuses anything else with `Error('not_a_state_file')`. Never writes to the source file; never guesses its path.
- [ ] **Step 1: Write the failing tests** with the synthetic fixture: `imports projects, groups and sessions with
  resume ids`; `skips home and missing folders and lists them`; `codex sessions are counted unavailable`;
  `re-import skips duplicates by path`; `a random JSON file is refused with not_a_state_file`.
- [ ] **Step 2–4:** run → FAIL, implement, run → PASS; typecheck; build.
- [ ] **Step 5: Commit** `feat(ide): import projects from a file`.

---

### Task 18: Phase 1 verification

**Files:**
- Create: `docs/TESTING-yuri-ide.md` (the manual walks from Tasks 12, 14, 15, 16 plus the review-focus cases)
- Modify: `CLAUDE.md` §3 table (rows for `apps/daemon/src/ide/*`, the session host and the renderer IDE files) and §4 (the `ide_*` message family; the `ide-` approval prefix in the `handlePermissionReply` order `aw-` → `ide-` → `yuri-` → brain)

- [ ] **Step 1:** Full checks: `pnpm typecheck`; `test` for shared-types, memory-engine, agent-watch, daemon, desktop-ui; `pnpm build` — all pass.
- [ ] **Step 2:** Name gate: `git grep -n -i -F -f ~/Projects/yuri-ide-reference/forbidden-names.txt` prints nothing.
- [ ] **Step 3:** Daemon-restart walk: with a Claude chat mid-turn and a running terminal, touch a daemon source file
  (tsx reloads); both continue and a pending approval is still answerable.
- [ ] **Step 4:** Packaged walk: `pnpm package`, copy `Yuri.app/Contents/Resources/daemon` to `/tmp` and run the daemon and
  host from there (CLAUDE.md §5), then run the app from `/Applications`: open the IDE and start a terminal session.
- [ ] **Step 5: Commit** `docs(ide): phase 1 testing walk and CLAUDE.md map`.

---

## Later phases (separate plans, written after Phase 1 lands)

Phase 2 editor (file tree, Monaco, search, symbols, LSP) · Phase 3 git, worktrees, PRs, terminals and scripts ·
Phase 4 team mode and the agent control server · Phase 5 the rest of parity (history, plans, usage, installed items,
marketplaces, zen, zoom, shortcuts, notifications, badge, keep-awake, auto-archive, voice approval of `ide-` cards).
