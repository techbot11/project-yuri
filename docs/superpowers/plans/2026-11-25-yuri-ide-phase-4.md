# Yuri IDE — Phase 4 (team mode and agent control) Implementation Plan

> **For agentic workers:** Implemented natively by Claude in this session (the user asked for the phases to run back
> to back; opencode delegation is off), task by task with TDD, one commit per reviewed task. Steps use checkbox
> (`- [ ]`) syntax.

**Goal:** Give Yuri IDE the reference app's team mode (a lead that hires role members, routes messages, asks for
gates, finishes with a summary; a role library with built-in and custom roles; pause / resume / cancel; a coordination
log; the task view with every member's live state) and its agent control server (an MCP server that lets IDE sessions
list / spawn / prompt / interrupt / move / rename / close sessions, read their output, manage worktrees and terminals,
and notify the user), served to IDE sessions only.

**Architecture:** The **socket** lives in the session host (`~/.yuri/ide/agent-control.sock`, 0600), so its path never
changes and calls in flight survive a daemon restart; the **tools and the team engine** live in the daemon, which owns
the store, git and the WS link. The host checks each call's per-session bearer, then forwards it to the daemon as a
`control_call` host event and returns the daemon's `control.reply`. Message delivery to member PTYs ("when the member
is settled") runs in the host, which has the PTYs and the status projection. Claude sessions reach the socket through
a tiny stdio MCP proxy shipped in `yuri-ide-events` (`--mcp-config` in the terminal view, SDK `mcpServers` in chat);
opencode sessions get the same tools through opencode's client-MCP websocket (`@opencode/client/mcp`), which names the
calling session itself. Team members are Claude terminal-view sessions launched with role flags, as in the reference.

**Tech Stack:** TypeScript, node `net` unix sockets, node-pty (host), Claude Code CLI flags + Agent SDK options,
`@opencode/client/mcp` `connectClientMcp` (already a dependency at 2.2.5), React 19 + zustand, dockview, vitest. No new
dependencies.

**Spec:** `docs/superpowers/specs/2026-11-24-yuri-ide-design.md` (§2 Team mode, Agent control tools; §5.1; §5.5 team
gates; §5.6; §5.8; §6 phase 4). Conventions and what exists: the Phase 1–3 plans and `…-build-log.md`.

**Reference regions** (`~/Projects/yuri-ide-reference/app-out/`): main `src/main/team/{roles,launch,activity,skill-watch,
harness,log,prompt,orchestrator}.ts`, `control/{status,team-tools,terminal-tools,tools,server}.ts`, `ipc/tasks.ts`,
`cli/claude/launcher.ts` (`roleFlags`), the plugin's `scripts/control-server.js`; renderer `components/task/*`,
`workspace/teamPanels.ts`, `components/sidebar/TaskRow.tsx`, `components/NewTaskModal.tsx`,
`components/settings-modal/TaskSection.tsx`, `lib/commands/providers/task.ts`.

## Global Constraints

- The reference app's name/author/bundle id appear nowhere (its proxy and error strings name it — reword them). Gate:
  `git grep -n -i -F -f ~/Projects/yuri-ide-reference/forbidden-names.txt` prints nothing before every commit.
- The control socket is `~/.yuri/ide/agent-control.sock`, mode 0600, dir 0700. A call is accepted only with
  `{sessionId, token}` matching a grant the daemon registered for that session (sha256 of a 32-byte random token,
  compared with `timingSafeEqual`). The token is only in the session's child env (`YURI_IDE_CONTROL_TOKEN`) and the SDK
  options object — never argv, logs or a file. `--mcp-config` JSON in argv carries `${YURI_IDE_…}` placeholders only.
- The caller is the session the token belongs to; nothing model-supplied names the caller. Every tool is scoped to the
  caller's project tree (its root project and that root's worktrees). Max 16 agent-created live sessions and 16 live
  agent terminals per tree; max 8 live members per task; gate wait 6 h.
- IDE sessions get no `yuri_*` brain tools and no Yuri endpoint bearer (`ideChildEnv` already strips `YURI_*` but
  `YURI_IDE_*`).
- Auto-allowed control tools (`--allowedTools` / SDK `allowedTools`): all except `create_terminal` and `write_terminal`,
  which run shell commands and so go through the session's own permission prompt.
- Writes only inside registered project roots/worktrees (terminal `cwd` clamped with `clampToRoot`); the team log
  `~/.yuri/ide/tasks/<taskId>.jsonl` and role prompts `~/.yuri/ide/tasks/prompts/<sessionId>.md` are 0600 in a 0700 dir.
- Spawn via `execFile`/node-pty argv through the login shell's `"$@"`, never a shell string built from model text
  (except `create_terminal`'s `command`, which is a shell line by definition, run as one `-c` argument).
- Team roles are Claude-only (spec §5.4); opencode sessions get the non-team control tools.
- Colours only from `styles/base.css` tokens; dark only. No Gemini call. Checks per touched package: `typecheck` →
  `test` → `build`; rebuild `@yuri/shared-types` and `@yuri/memory-engine` before the daemon.

## Review Focus

1. A call with a missing/forged token, or a valid token with another session's id → refused, no tool runs (Task 3 test
   `refuses a token granted to another session`).
2. A tool given a project, session, terminal or `cwd` outside the caller's tree (another root, `../`, an absolute path
   elsewhere) → refused with a "not in this project" error (Task 5 tests `scopes projects to the caller's tree`,
   `create_terminal clamps cwd`).
3. The daemon restarts while a member waits in `team_request_gate` → the gate stays open, and the user's later answer
   reaches that member (Task 3 test `replays gate calls to a new daemon`; Task 6 test `requestGate reuses the open gate`).
4. A team message arrives while the member is mid-turn or the user is typing in its terminal → delivered after the turn
   settles, around the draft, never merged into it (Task 3 test `deliver settled waits for the turn to end`).
5. An opencode session that is not an IDE session (same folder, user's own) calls a `yuri-ide` tool → refused (Task 7
   test `refuses sessions the IDE does not own`).

---

### Task 1: Types and store — tasks, members, gates, roles, session lineage

**Files:** Modify `packages/shared-types/src/ide.ts`, `packages/memory-engine/src/{db.ts,ide-store.ts,ide-store.test.ts}`.

**Produces (shared-types):**
```ts
export type IdeTaskStatus = 'composing' | 'running' | 'awaiting-approval' | 'paused' | 'done' | 'failed' | 'cancelled';
export type IdeApprovalMode = 'gated' | 'autonomous';
export interface IdeTaskRole { id: string; name: string; label: string; icon?: string; description: string; systemPrompt: string;
  writes: boolean; requiredSkills: string[]; resources: string[]; builtIn?: boolean; enabled: boolean }
export interface IdeRoleLaunch { systemPrompt: string; permissionMode: 'auto'; disallowedTools?: string[]; readDirs?: string[]; displayName?: string }
export type IdeMemberState = 'starting' | 'working' | 'idle' | 'blocked' | 'done' | 'failed' | 'dismissed';
export interface IdeTask { id: string; projectId: string; title: string; brief: string; status: IdeTaskStatus; approvalMode: IdeApprovalMode;
  roleIds: string[]; leadSessionId: string | null; summary: string | null; createdAt: number; endedAt: number | null; endedReason: string | null }
export interface IdeTaskMember { id: string; taskId: string; sessionId: string; projectId: string; roleId: string; role: string; title: string;
  charter: string; reportsTo: string | null; writes: boolean; skillsRequired: string[]; skillsSeen: string[]; launch: IdeRoleLaunch;
  hiredAt: number; dismissedAt: number | null; state: IdeMemberState }
export interface IdeTaskGate { id: string; taskId: string; memberId: string; checkpoint: string; summary: string; at: number;
  decision: 'approved' | 'rejected' | null; decidedAt: number | null; note: string | null }
export type IdeTaskMessageKind = 'brief' | 'hire' | 'note' | 'question' | 'answer' | 'handoff' | 'progress' | 'result' | 'blocked'
  | 'dismiss' | 'gate-request' | 'gate-decision' | 'user';
export interface IdeTaskMessage { id: string; taskId: string; kind: IdeTaskMessageKind; from?: string; to?: string; body: string; artifacts?: string[]; at: number }
```
`IdeSession` gains `parentSessionId: string | null; createdBy: 'user' | 'agent'`. `IdeSettings` gains `taskRoles: IdeTaskRole[]`
(stored as given; seeding is the daemon's) and `taskRolesDisabledByProject: Record<string, string[]>`. `IdeState` gains
`tasks: IdeTask[]; taskMembers: IdeTaskMember[]; taskGates: IdeTaskGate[]`.

**Produces (IdeStore):** `addSession` input accepts optional `parentSessionId`, `createdBy` (default `null` / `'user'`);
`moveSession(id, projectId, cwd)`; `addTask(Omit<IdeTask, 'id' | 'createdAt' | 'endedAt' | 'endedReason' | 'summary' | 'leadSessionId'>): IdeTask`;
`updateTask(id, patch: Partial<Omit<IdeTask, 'id'>>): IdeTask | null`; `removeTask(id)` (members + gates too);
`addTaskMember(Omit<IdeTaskMember, 'id' | 'hiredAt' | 'dismissedAt' | 'skillsSeen'>): IdeTaskMember`; `updateTaskMember(id, patch)`;
`markMemberSkillSeen(memberId, skill): boolean`; `memberForSession(sessionId): IdeTaskMember | null`; `addTaskGate(Omit<IdeTaskGate,
'id' | 'at' | 'decision' | 'decidedAt' | 'note'>): IdeTaskGate`; `resolveTaskGate(id, decision, note?): IdeTaskGate | null` (null when
already decided). Tables `ide_tasks`, `ide_task_members`, `ide_task_gates` (`CREATE TABLE IF NOT EXISTS`, JSON columns for
arrays/launch); `ide_sessions` gets `parent_session_id`, `created_by` via `addColumnIfMissing`. Ids `k_…` (task), `m_…`, `g_…`.

- [ ] **Step 1: Failing tests** in `ide-store.test.ts`: `stores a task with members and gates` (round-trips every field incl.
  `launch` and `roleIds`), `resolveTaskGate answers once` (second call → null), `removeTask removes members and gates`,
  `markMemberSkillSeen only for required skills, once`, `sessions keep parent and createdBy` (defaults `null`/`'user'`),
  `settings round-trip taskRoles and taskRolesDisabledByProject`.
- [ ] **Step 2:** `pnpm --filter @yuri/memory-engine test -- ide-store` → FAIL.
- [ ] **Step 3:** Implement types, tables, methods; `state()` includes the three task lists.
- [ ] **Step 4:** memory-engine test → PASS; build shared-types and memory-engine; daemon `tsc --noEmit` still clean (fix
  `IdeSession` literals the new fields break).
- [ ] **Step 5:** Name gate, commit `feat(ide): task, member and gate store`.

### Task 2: Team core — roles, prompts, harness brief, coordination log

**Files:** Create `apps/daemon/src/ide/team/{roles,prompt,harness,log}.ts`, `team/team-core.test.ts`.

**Produces:**
- `roles.ts`: `BUILT_IN_ROLES: IdeTaskRole[]` (orchestrator, planner, architect, builder, reviewer, tester — ported prompts,
  descriptions and icons; only `builder` writes); `LEAD_ROLE = 'orchestrator'`; `sanitizeTaskRoles(v: unknown): IdeTaskRole[] | undefined`
  (port; ids/names unique, names lower-cased, built-ins keep their name); `seedTaskRoles(stored?)` (adds missing built-ins);
  `resolveRoster(settings, rootProjectId)` (enabled and not disabled for that root; the lead always); `rosterForTask(settings, roleIds)`;
  `roleLaunchProfile(role): { permissionMode: 'auto'; disallowedTools?: string[] }` (read-only → `['Edit','Write','NotebookEdit']`);
  `skillMatches(required, seen)` (case-insensitive, compares the part after the last `:` too); `missingSkills(member)`.
- `prompt.ts`: `frameMessage({fromLabel, kind, body, artifacts?})`, `buildMemberPrompt({task, spec, roster, charter, reportsToLabel})`,
  `buildLeadPrompt({task, spec, roster, harness, maxMembers})` — the reference text, tool names as the agent sees them
  (`team_hire`, … unprefixed, matching the MCP tool names).
- `harness.ts`: `buildHarnessBrief(projectPath, home = os.homedir()): Promise<string>` — skills from `<project>/.claude/skills/*`
  and `~/.claude/skills/*` (directory names, ≤ 40 each), docs as the reference (`CLAUDE.md`, `AGENTS.md`, `README.md`,
  `CONTRIBUTING.md`, `ARCHITECTURE.md`, `docs/`, `.claude/`, `.cursor/` one level, `.md` only); `''` when nothing found.
- `log.ts`: `class TaskLog { constructor(dir: string, onMessage: (m: IdeTaskMessage) => void); append(input: Omit<IdeTaskMessage,'id'|'at'>): IdeTaskMessage;
  read(taskId): Promise<IdeTaskMessage[]>; flush(): Promise<void> }` — body capped at 8,000 chars (+ `\n… [truncated]`), ≤ 40 artifacts,
  appends serialized per task, file 0600 in a 0700 dir; `taskId` must match `/^k_[A-Za-z0-9_-]{4,40}$/` (no path from input).

- [ ] **Step 1: Failing tests:** `seeds missing built-ins and keeps custom roles`, `sanitize drops duplicate names and keeps built-in names`,
  `resolveRoster keeps the lead even when disabled`, `read-only roles cannot edit`, `skill matching uses the name after the colon`,
  `lead prompt states the roster, the max members and gated mode`, `member prompt names who it reports to`, `harness lists skills
  and docs` (temp dirs), `log appends, caps the body and reads back in order`, `log refuses a task id with a slash`.
- [ ] **Step 2:** run → FAIL. **Step 3:** implement. **Step 4:** `pnpm --filter @yuri/daemon test -- team-core` → PASS.
- [ ] **Step 5:** gate, commit `feat(ide): team roles, prompts, harness brief and task log`.

### Task 3: Session host — control socket, call forwarding, hook events, settled delivery

**Files:** Create `apps/daemon/src/ide/host/control-server.ts`, `host/control-server.test.ts`. Modify `host/protocol.ts`,
`host/events.ts` (+ test), `host/pty-manager.ts` (+ test), `host/main.ts`, `paths.ts` (`controlSock`), `host-runtime.ts` (env).

**Produces:**
- Protocol: HostEvent `{ event: 'control_call'; callId: string; sessionId: string; tool: string; args: Record<string, unknown> }` and
  `{ event: 'hook'; sessionId: string; name: string; notificationType?: string; skillName?: string }`. Ops `control.grant {sessionId, tokenHash}`,
  `control.revoke {sessionId}`, `control.reply {callId, ok, result?, error?}`, `pty.deliver {sessionId, text, mode: 'first' | 'settled'}`.
- `startControlServer({ sockPath, grants: ControlGrants, forward(call): void, daemonConnected(): boolean }): Promise<{ close(); reply(callId, r); onDaemonConnected(); }>`.
  Wire: newline JSON `{id, tool, args, sessionId, token}` → `{id, ok, result | error}`; tool `__list__` is forwarded too (the daemon
  decides the list). Lines > 1 MB destroy the socket. No daemon connected → wait up to 10 s, then
  `{ok:false, error:'Yuri is restarting. Try again in a moment.'}`. When the daemon link drops with calls in flight: calls to
  `team_request_gate` are kept and re-forwarded on the next connection (same `callId`); every other in-flight call is answered
  `'Yuri restarted while that ran. Check list_sessions before trying again.'`.
- `class ControlGrants { grant(sessionId, tokenHash); revoke(sessionId); check(sessionId, token): boolean }`.
- `StatusProjection.waitForEvent(sessionId, timeoutMs): Promise<void>` (resolves on that session's next event or timeout).
- `PtyManager.deliver(sessionId, text, mode, status)` (or in main.ts): per-session chain; `first` = wait for the session's first hook
  event (≤ 20 s) + 600 ms, then `submitPrompt`; `settled` = poll the projection every 400 ms until not `working` or `awaitingInput`
  (≤ 120 s), then `submitPrompt`. A dead PTY ends quietly.
- `main.ts` emits `hook` for every parsed event, registers the four ops, starts the control server at `paths.controlSock`
  (`YURI_IDE_CONTROL_SOCK` overrides, as `YURI_IDE_HOST_SOCK` does) and tells it when the daemon client connects/disconnects
  (`startHostServer`'s `onClientChange`).

- [ ] **Step 1: Failing tests** (`/tmp/yi-…` sockets, short paths): `answers a granted call through the daemon`,
  `refuses a missing or wrong token`, `refuses a token granted to another session`, `revoke stops a session's calls`,
  `waits for the daemon then gives up after 10 s` (fake timers or injected wait), `replays gate calls to a new daemon`
  (a `team_request_gate` in flight across a disconnect is forwarded again and its later reply reaches the caller; a
  `spawn_session` in flight is answered with the restart error), `socket file is 0600`; events: `waitForEvent resolves on the
  next event`; pty: `deliver settled waits for the turn to end` (status working → idle releases it), `deliver first waits for
  the first event`.
- [ ] **Step 2:** FAIL. **Step 3:** implement. **Step 4:** `pnpm --filter @yuri/daemon test -- ide/host` → PASS.
- [ ] **Step 5:** gate, commit `feat(ide): agent control socket in the session host`.

### Task 4: The proxy and injecting it into IDE sessions (Claude terminal + chat), role flags

**Files:** Create `apps/daemon/resources/yuri-ide-events/scripts/control.cjs`, `apps/daemon/src/ide/control/inject.ts`,
`control/inject.test.ts`, `control/proxy.test.ts`. Modify `agents/claude-launcher.ts`, `agents/core.ts` (`buildLaunchSpec` gets
`role?: IdeRoleLaunch` and `control?: { sock: string }`), `agents/claude-chat.ts` (`mcpServers`, `allowedTools` options),
`agents/agents.test.ts`, `service.ts` (`open()` mints a token per start, grants it, passes env/role; `stopLive` revokes).

**Produces:**
- `control.cjs`: MCP stdio server (`initialize` echoes the client's protocol version, `tools/list` → `__list__`, `tools/call` →
  call, errors as `isError` results, unknown method → -32601), server name `yuri-ide`; reads `YURI_IDE_SESSION_ID`,
  `YURI_IDE_CONTROL_SOCK`, `YURI_IDE_CONTROL_TOKEN`; without them it serves an empty tool list. No reference wording.
- `inject.ts`: `CONTROL_SERVER = 'yuri-ide'`; `AUTO_ALLOWED_CONTROL_TOOLS: string[]` (`mcp__yuri-ide__<name>` for every tool but
  `create_terminal`, `write_terminal`); `controlMcpConfigArg(o: { nodePath; scriptPath; packaged }): string` (JSON for
  `--mcp-config`, env values are `${YURI_IDE_SESSION_ID}`, `${YURI_IDE_CONTROL_SOCK}`, `${YURI_IDE_CONTROL_TOKEN}`, plus
  `ELECTRON_RUN_AS_NODE: '1'` when packaged); `controlMcpServerForSdk(o, env): Record<string, unknown>` (real values, for the SDK);
  `mintControlToken(): { token: string; hash: string }`; `writeRolePrompt(dir, sessionId, text): string` (0600 file, id validated).
- Launcher: `--mcp-config <json> --allowedTools <auto list…>` always; with `role`: `--append-system-prompt-file <file>`,
  `--permission-mode auto`, `--disallowedTools …`, `--name <displayName>`, `--add-dir <dir>` per readDir. Env adds
  `YURI_IDE_CONTROL_SOCK`, `YURI_IDE_CONTROL_TOKEN`.

- [ ] **Step 1: Failing tests:** proxy (spawn `node control.cjs` against a fake socket): `lists tools from the socket`,
  `returns tool errors as isError`, `serves no tools outside Yuri IDE`; inject: `mcp-config holds placeholders, never the token`,
  `create_terminal and write_terminal are not auto-allowed`; launcher: `role flags are passed as separate argv entries`,
  `token is in env, not argv`; chat: `chat options carry the control server and allowed tools`; service: `opening a session grants
  a fresh token and stopping revokes it` (fake host records ops).
- [ ] **Step 2:** FAIL. **Step 3:** implement. **Step 4:** daemon IDE tests → PASS.
- [ ] **Step 5:** gate, commit `feat(ide): control proxy and per-session injection`.

### Task 5: Control tools — projects, sessions, worktrees, terminals, notify

**Files:** Create `apps/daemon/src/ide/control/{scope,tools,terminal-tools,dispatch,relocate}.ts`, `control/tools.test.ts`.
Modify `service.ts` (spawn with parent/createdBy, headless PTY size 120×40, `sessionOutput`, `moveSession`, `deliver`, status getter,
`onHostEvent` routes `control_call` to the dispatcher and replies with `control.reply`).

**Produces:**
- `scope.ts`: `class ControlError`; `resolveScope(state, callerSessionId): Scope` (`{caller, callerProject, root, projects}`);
  `inScope`, `scopedProject(scope, id?)`, `scopedSession`, `str`, `requireStr`.
- `tools.ts`: `ControlTool = { name; description; inputSchema; run(args, ctx: ToolCtx): unknown | Promise<unknown> }`; `ToolCtx = { scope; svc: ControlHost }`
  where `ControlHost` is the slice of IdeService the tools use (declared in `dispatch.ts`). Tools (reference descriptions, reworded
  where they name the reference): `list_projects`, `list_sessions`, `read_session_output` (terminal: host replay tail; Claude chat: items
  → text; opencode: history → text; `maxChars` 200…100,000, default 4,000), `list_worktrees`, `create_worktree` (via
  `service.createWorktree`, new branch when it does not exist), `remove_worktree` (refuses the root and the caller's own worktree),
  `spawn_session` (parent = caller, `createdBy: 'agent'`, adapter = requested ∥ caller's, chat view when the caller is in chat and the
  adapter has chat, else terminal; first prompt via `deliver('first')` or chat send; limit 16), `send_prompt`, `interrupt_session`,
  `close_session` (descendants too; never self), `move_session` (Claude only; relocates the transcript, waits for the turn to end when
  running; refused for task members), `rename_session`, `notify_user` (team members other than the lead are told to use `team_report`).
- `terminal-tools.ts`: `list_terminals`, `read_terminal_output` (plain text unless `raw`), `create_terminal` (`cwd` clamped, limit 16,
  `createdBy: 'agent'` tracked in memory), `write_terminal`, `interrupt_terminal` (`\x03`), `close_terminal`, `rename_terminal` (not scripts).
- `relocate.ts`: `relocateClaudeTranscript(fromCwd, toCwd, resumeId, home?): boolean` — copies `~/.claude/projects/<slug(from)>/<id>.jsonl`
  to `<slug(to)>` (`slug` = path with every non-alphanumeric char → `-`); `resumeId` must be a UUID.
- `dispatch.ts`: `class ControlDispatcher { constructor(host: ControlHost, team?: TeamTools); list(callerSessionId); run(callerSessionId, tool, args): Promise<unknown> }`
  — team tools listed only for task members; unknown session → `ControlError('This session is not a Yuri IDE session.')`; a
  non-`ControlError` becomes `'Yuri IDE could not complete that action.'` (logged).

- [ ] **Step 1: Failing tests** (fake `ControlHost` over a real `IdeStore` on `:memory:`): `scopes projects to the caller's tree`,
  `spawn_session nests under the caller and enforces 16`, `close_session closes descendants but never the caller`,
  `send_prompt refuses the caller itself`, `read_session_output clamps maxChars`, `create_terminal clamps cwd` (`../x`, `/etc` refused),
  `create_terminal and terminals limit 16`, `remove_worktree refuses the root`, `move_session refuses task members`,
  `relocate copies the transcript to the new slug`, `team tools are hidden from non-members`, `unknown callers are refused`.
- [ ] **Step 2:** FAIL. **Step 3:** implement. **Step 4:** PASS.
- [ ] **Step 5:** gate, commit `feat(ide): agent control tools`.

### Task 6: Team orchestrator and team tools

**Files:** Create `apps/daemon/src/ide/team/{orchestrator,team-tools}.ts`, `team/orchestrator.test.ts`. Modify `service.ts`
(`team` field; host `hook` events → `orchestrator.onHook`; state seeds `taskRoles`; `reconcileTasks(liveIds)` after a host snapshot).

**Produces:**
- `class TeamError extends Error`; `class TeamOrchestrator` with deps `{ store; log: TaskLog; svc: TeamHost; harness(path): Promise<string>;
  now?; gateTimeoutMs? }` (`TeamHost` = start a member session `(o: {projectId, name, parentSessionId, launch}) => Promise<IdeSession>`,
  `deliver(sessionId, text, mode)`, `interrupt(sessionId)` (ESC to the PTY), `stop(sessionId)`, `remove(sessionId)`, `alive(sessionId)`,
  `status(sessionId)`, `changed()`). Methods (ported): `createTask({projectId, title, brief, approvalMode, roleIds?})` (≥ 2 roles incl.
  the lead, Claude must be available, lead named "Lead", first prompt via `deliver('first')`), `hire`, `interrupt`, `dismiss`,
  `requestGate` (autonomous → approved at once; gated → task `awaiting-approval`, member `blocked`, 6 h timeout → rejected;
  **an open gate of the same member and checkpoint is reused**, not duplicated), `resolveGate`, `finish` (≥ 2 roles took part; no
  skills owed), `cancel`, `pause`, `resume`, `remove`, `sendUserMessage`, `onHook(e)` (member state + skills seen, as
  `team/activity.ts` / `skill-watch.ts`), `reconcile(liveSessionIds)` (live tasks whose lead is gone → `failed`, "Interrupted — the
  session host stopped while this task was running."; working/blocked/starting members not alive → `idle`). Messages routed with
  `routeMessage` semantics: logged always, delivered (framed) with `deliver('settled')` unless `deliver: false`.
- `team-tools.ts`: `buildTeamTools(orch): ControlTool[]` — `team_hire`, `team_message`, `team_report`, `team_interrupt`, `team_roster`,
  `team_dismiss`, `team_request_gate`, `team_finish` (reference schemas and descriptions).

- [ ] **Step 1: Failing tests** (fake `TeamHost`, `:memory:` store, temp log dir): `createTask needs two roles`, `createTask starts the
  lead and sends the brief`, `hire refuses roles off the roster and past 8 members`, `report result marks the member done and tells its
  manager`, `requestGate in autonomous mode approves at once`, `gated requestGate waits for resolveGate`, `requestGate reuses the open
  gate`, `gate times out as rejected`, `finish refuses one role and owed skills`, `cancel releases members and gates, keeps the lead`,
  `pause interrupts everyone and resume tells the lead`, `onHook moves member state and records skills`, `reconcile fails tasks whose
  lead is gone`, `dismiss only by the manager or the lead` (tools), `team_message refuses self and dismissed members` (tools).
- [ ] **Step 2:** FAIL. **Step 3:** implement. **Step 4:** PASS.
- [ ] **Step 5:** gate, commit `feat(ide): team orchestrator and team tools`.

### Task 7: opencode sessions get the control tools (client MCP)

**Files:** Create `apps/daemon/src/ide/control/opencode-mcp.ts`, `control/opencode-mcp.test.ts`. Modify `agents/opencode.ts`
(`ideSessionFor(nativeId): string | null`), `boot.ts` (expose the service endpoint), `service.ts` (call `bridge.sync` when owned
opencode sessions change).

**Produces:** `class OpencodeControlBridge { constructor(d: { connect: (o: ClientMcpOptions) => { close(): Promise<void> }; endpoint(): Promise<{ url: string; headers: Record<string, string> } | null>;
ideSessionFor(nativeId): string | null; dispatcher: ControlDispatcher }); sync(directories: string[]): Promise<void>; close(): Promise<void> }` — one
`connectClientMcp({ name: 'yuri-ide', url, headers, directory, tools })` per project folder that has an IDE opencode session, closed when
the last one goes; each tool handler maps `ctx.sessionID` to the IDE session and runs the dispatcher; an unknown or missing session →
`isError` "These tools only work in Yuri IDE sessions."; results as one JSON text block. Team tools are not offered.

- [ ] **Step 1: Failing tests:** `opens one connection per folder with IDE opencode sessions`, `closes a folder's connection when its last
  session goes`, `refuses sessions the IDE does not own`, `runs the tool as the owning IDE session`.
- [ ] **Step 2:** FAIL. **Step 3:** implement. **Step 4:** PASS.
- [ ] **Step 5:** gate, commit `feat(ide): control tools for opencode sessions`.

### Task 8: WS contract, boot wiring, notch "needs you" for gates

**Files:** Create `apps/daemon/src/ide/team-contract.ts`, `team-contract.test.ts`. Modify `ws-contract.ts` (dispatch `TEAM_TYPES`, header
comment), `boot.ts` (dispatcher, orchestrator, bridge, `notify`), `rows.ts` (+ test), `server.ts` (`notify` → `sendToPrimary`),
`CLAUDE.md` contract paragraph.

**Produces:** UI → daemon (all answered by `ide_result`): `ide_tasks_create {projectId, title, brief, approvalMode, roleIds?, rememberForProject?}`
(→ `{task}`; TeamError text is the error), `ide_tasks_cancel {taskId, reason?}`, `ide_tasks_delete {taskId}`, `ide_tasks_pause {taskId}`,
`ide_tasks_resume {taskId}`, `ide_tasks_messages {taskId}` (→ `IdeTaskMessage[]`), `ide_tasks_send {taskId, memberId, body}`,
`ide_tasks_resolve_gate {gateId, decision, note?}`, `ide_roles_update {taskRoles?, taskRolesDisabledByProject?}` (sanitized, seeded),
`ide_roles_reset {roleId}` (built-in back to shipped). Daemon → UI BROADCAST: `ide_task_message {message}`. `ideRows` marks the lead
session's row `asks` while its task has an open gate.

- [ ] **Step 1: Failing tests:** contract `creates a task and answers the asker`, `rejects a bad approval mode`, `resolve_gate answers
  once`, `roles_update sanitizes and seeds`; rows `an open gate makes the lead's row ask`.
- [ ] **Step 2:** FAIL. **Step 3:** implement and wire. **Step 4:** full IDE folder tests + daemon `tsc --noEmit` + daemon build PASS.
- [ ] **Step 5:** gate, commit `feat(ide): team contract and wiring`.

### Task 9: Renderer — types, messages, store, pure team helpers

**Files:** Modify `apps/desktop-ui/src/renderer/lib/{ide-types,ide-messages}.ts`, `stores/ide.ts`, `lib/ide-panels.ts` (panel kind
`task`). Create `lib/ide-team.ts`, `lib/ide-team.test.ts`, `stores/ideTasks.ts`.

**Produces:** types mirrored; `applyIdeMessage` handles `ide_task_message` (→ `useIdeTasks.append`); `useIdeTasks` (`messages[taskId]`,
`load(taskId)` via `ide_tasks_messages`, `append`, de-dupe by id). `ide-team.ts`: `TASK_STATUS_COPY` (label + tone class per status:
Composing, Running, Waiting on you, Paused, Done, Failed, Cancelled), `layoutTeam(members, maxWidth)` (port: tree by `reportsTo`, rows
chunked to fit, `GAP_X 24`, `GAP_Y 32`), `memberLabel`, `missingSkillsOf`, `liveMembers`, `openGateFor(taskId, gates)`,
`rolesForNewTask(settings, rootProjectId)` (enabled + per-repo disables), `taskPanelId(taskId)`.

- [ ] **Step 1: Failing tests:** `layoutTeam puts the lead on top and reports under their manager`, `layoutTeam wraps wide rows`,
  `status copy covers every status`, `rolesForNewTask honours per-repo disables`, `messages de-dupe by id`.
- [ ] **Step 2:** FAIL. **Step 3:** implement. **Step 4:** `pnpm --filter @yuri/desktop-ui test -- ide-team` PASS.
- [ ] **Step 5:** gate, commit `feat(ide): renderer team helpers`.

### Task 10: Team UI — task panel, new task, sidebar rows, role library

**Files:** Create `components/ide/team/{TaskPanel,TeamGraph,CoordinationTimeline,GateBar,NewTaskModal,RoleLibrary,TaskRows}.tsx`,
`styles/ide-team.css`. Modify `Workspace.tsx` (panel `task`), `Sidebar.tsx` (Tasks section under each project + "New Task…"),
`IdeShell.tsx` (⌘⇧T / title-bar command opens New Task; mounts `NewTaskModal`), session terminal view reused for the log pane.

Matches the reference layout: a task tab with an optional gate bar on top (`<member> is asking to proceed`, checkpoint chip, summary,
note input, Reject / Approve), then panes **Team** (graph of member cards: title, role icon + label, state dot, live tool), **Coordination**
(timeline: from → to, kind, body, files; click selects the member) and **Session** (the selected member's terminal; "Open in its own
tab"); header with status chip, "N skills owed", ⋯ menu (Pause / Resume / Task details / Cancel, Delete when ended) and a message box
"Note to the team" sending `ide_tasks_send` to the selected member. New Task: title, brief ("Describe the outcome, not the steps."),
Involvement (Autonomous / Gated at handoffs), role checkboxes with "Remember this selection for this repository", Start task. Role
library: list + editor (label, name, description "When to hire this", prompt, edits files, required skills, read first), Add role,
Restore shipped (built-ins), delete (custom only), per-repo switch. Yuri tokens only.

- [ ] **Step 1:** Build the components against Task 9's helpers.
- [ ] **Step 2:** desktop-ui `typecheck`, `test`, `build` PASS.
- [ ] **Step 3:** gate, commit `feat(ide): team task view, new task and role library`.

### Task 11: Review, docs

- [ ] Independent security review of the daemon + host diff (token handling, scoping, socket, proxy); fix findings.
- [ ] Phase 4 rows in the build log; Phase 4 walk + "Known limits after Phase 4" in `docs/TESTING-yuri-ide.md`; CLAUDE.md map rows
  (`ide/{team,control}/*`, `host/control-server.ts`, the proxy, renderer team files) and the contract paragraph.
- [ ] Workspace `typecheck`, daemon + desktop-ui + memory-engine tests, `build`; gate; commit `fix(ide): phase 4 review fixes; testing
  walk, map and build log`.
