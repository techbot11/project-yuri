# Yuri IDE Phase 6 Implementation Plan — closing the parity gaps

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Close every gap in "Known limits (after Phase 5)" and the two Phase 4 lower findings, then re-check the §2 parity
checklist and build what is still missing (the chat's effort picker, context view, background tasks and sign-in prompt).

**Architecture:** Mostly renderer work on top of daemon messages that already exist (reorder, groups, retract), plus small
daemon/host/main changes: a host-side grant revoke on PTY exit, a realpath cwd check, a 0600 `trash-roots.json` the daemon
writes and Electron main reads, a Claude `custom-title` record on rename, opencode's `experimental.usage.limits`, a fixed
`home` project, validated project/group patches, and four new chat requests (effort, context, task read/stop).

**Tech Stack:** TypeScript, React 18 + zustand (renderer), Node daemon + detached session host, Claude Agent SDK, `@opencode/client` 2.2.5, vitest.

**Spec:** `docs/superpowers/specs/2026-11-24-yuri-ide-design.md` (§2 parity checklist); reference logic in
`~/Projects/yuri-ide-reference/app-out/main/index.js` (`//#region src/main/...`) and its renderer bundle.

## Global Constraints

- The reference app's name/author/bundle id appears nowhere in the repo: `git grep -n -i -F -f ~/Projects/yuri-ide-reference/forbidden-names.txt` prints nothing before every commit.
- Pin new deps exactly (`pnpm add -E`). This plan adds none.
- Per touched package: typecheck → test → build (desktop-ui typecheck = its `typecheck` script; rebuild `@yuri/shared-types` / `@yuri/memory-engine` before the daemon typechecks).
- No new Gemini calls. Spawn via execFile argv only. Tokens never in argv, logs or non-0600 files.
- Yuri's tokens only for UI chrome; group gradients and project colours are user data (hex) as in the reference.
- One commit per reviewed task, on `feat/editor-mode`, never pushed.

## Review Focus

1. A session renamed to text with quotes, newlines or 1,000 characters still appends ONE valid JSON line to the transcript (trimmed, ≤ 120 chars). → Task 3 test.
2. `trash-roots.json` missing, unreadable or malformed: main refuses every trash (fails closed), never falls back to the depth-only check. → Task 2 test.
3. A path whose parent folder is a symlink out of the project is refused by main (realpath of the parent), while a symlink file itself inside the project may be trashed (the link moves, not its target). → Task 2 test.
4. Retract after the agent has already started answering removes nothing and leaves the draft as it was. → Task 4 test.
5. Dragging a project onto itself, onto Home, or a worktree row is a no-op (no request sent). → Task 8 test.

---

### Task 1: Grants die with their session; terminal cwd checked by realpath

**Files:** Modify `apps/daemon/src/ide/host/control-server.ts`, `host/main.ts`, `ide/paths.ts`, `ide/control/terminal-tools.ts`; tests next to them.

**Interfaces:** Produces `revokeOnExit(grants: ControlGrants, e: HostEvent): void` (control-server.ts) and `realInside(root: string, p: string): string | null` (paths.ts: `clampToRoot` first, then `fs.realpathSync` of both; null when missing, not a directory, or outside the real root).

- [ ] Test `revokeOnExit`: after `grant('s1', h)`, a `{event:'pty_exit', sessionId:'s1'}` makes `check('s1', token)` false; other events leave it.
- [ ] Test `realInside`: temp root with `sub/` → returns real path; `link → /tmp-outside` symlink → null; `../x` → null; a file → null.
- [ ] Run both, see them fail; implement; host `main.ts` wraps the PtyManager `emit` so every event goes through `revokeOnExit` before `broadcast`.
- [ ] `create_terminal` uses `realInside(project.path, cwdArg)`; message unchanged. Tests pass; commit `fix(ide): revoke a session's grant when it exits; realpath terminal cwd`.

### Task 2: Main-process allow-list for `ide-trash`

**Files:** Create `apps/daemon/src/ide/trash-roots.ts` (+test); modify `ide/paths.ts` (`trashRoots` path `~/.yuri/ide/trash-roots.json`), `ide/service.ts` (write on every `changed()`, after boot), `apps/desktop-ui/src/main/ide-trash.ts` (+test), `main/index.ts` handler.

**Interfaces:** daemon `trashRootsFor(projects: IdeProject[], home: string): string[]` = every project path except id `home`, plus `~/.claude/skills`, `~/.claude/agents`, `~/.claude/projects`; `writeTrashRoots(file, roots)` writes `{"roots":[…]}` atomically (tmp + rename) with mode 0600, skipping the write when unchanged. Main `readTrashRoots(file): string[]` (`[]` on any error) and `isTrashable(p, home, roots): p is string` — the old depth/home checks AND `realpath(dirname(p)) + '/' + basename(p)` strictly inside `realpath(root)` of some root (roots that do not exist are skipped).

- [ ] Tests (daemon): roots exclude `home`; file mode 0600; unchanged roots do not rewrite (mtime kept).
- [ ] Tests (main): inside a root → true; the root itself → false; outside every root → false; parent symlinked outside → false; empty roots → false; `readTrashRoots` on missing / `{}` / bad JSON → `[]`.
- [ ] Implement; the main handler reads the file on each request (`readTrashRoots(join(homedir(), '.yuri/ide/trash-roots.json'))`). Commit `fix(ide): ide-trash only inside registered projects and agent folders`.

### Task 3: Session names pushed back to the agent

**Files:** Modify `apps/daemon/src/ide/history.ts` (+test), `ide/service.ts` (`renameSession`), `ide/ws-contract.ts` (`ide_sessions_rename` → `svc.renameSession`), `ide/agents/opencode.ts` (title update).

**Interfaces:** `appendClaudeTitle(cwd: string, resumeId: string, name: string, home?: string): boolean` appends `{"type":"custom-title","customTitle":<name>,"sessionId":<resumeId>}\n` to the transcript `claudeTranscriptPath` finds (false when none). `IdeService.renameSession(id, name)` (exists, used by agent control) now also: Claude → `appendClaudeTitle`; opencode with a resume id → `OpencodeAdapter.setTitle(sessionID, title)` (`client.session.update`), errors swallowed.

- [ ] Test: quotes/newline name → exactly one new line, `JSON.parse` gives the trimmed name; 1,000-char name capped at 120; no transcript → false, nothing written.
- [ ] Implement; WS rename uses `renameSession` with `name.trim().slice(0,120)`, empty refused. Commit `feat(ide): push session names back to Claude Code and opencode`.

### Task 4: Chat retract (Esc while a turn runs)

**Files:** Modify `packages/shared-types/src/ide.ts` + `renderer/lib/ide-types.ts` (`ChatItem.removed?: boolean`), `apps/daemon/src/ide/host/chat-manager.ts` (+test), `host/main.ts` (`chat.retract` returns the result), `renderer/lib/ide-messages.ts` (drop removed items), `components/ide/ChatView.tsx`.

**Interfaces:** `ChatManager.retract(sessionId): Promise<{ text: string } | null>` — interrupt, then if the newest item is still the same `user` item, delete it and emit it once with `removed: true`; the reference's semantics (`chat-manager.ts retract`).

- [ ] Test: user item last → returns its text, emits `removed`; an assistant item after it → null, nothing removed; interrupt is called either way.
- [ ] Renderer: reducer test — an item with `removed` leaves the list. Composer: Esc with an empty draft while working → `ide_chat_retract`, draft set to the returned text; placeholder says "Esc takes your message back".
- [ ] Commit `feat(ide): take back an unanswered chat message`.

### Task 5: Chat effort picker and context view

**Files:** `agents/claude-chat.ts` (`setEffort` via `query.applyFlagSettings({effortLevel})`), `host/chat-manager.ts`/`host/main.ts` (`chat.setEffort`), `service.ts` (`setEffort` remembers `chatDefaults.claude.effort` like `setModel`), `ws-contract.ts` (`ide_chat_set_effort {sessionId, value}`, `ide_chat_context {sessionId}`), new pure `renderer/lib/ide-context.ts` (+test), `ChatView.tsx`.

**Interfaces:** `contextView(raw: unknown): { used: number; max: number; rows: { label: string; tokens: number; kind: 'used'|'reserved'|'free' }[] } | null` — the reference's mapping of `getContextUsage({detail:'summary'})` (`categories` minus `deferred` and zero rows; `buffer` → reserved). Efforts offered: `low | medium | high | xhigh | max`, plus default.

- [ ] Tests: `contextView` on a synthetic SDK shape and on `null`/garbage; `cleanEffort` refuses anything outside the list.
- [ ] UI: effort select beside the model picker (Claude chat only); a "Context" button opening a small popover with the bar and rows. Commit `feat(ide): chat effort picker and context view`.

### Task 6: Chat background tasks and the sign-in prompt

**Files:** `agents/claude-chat.ts` (+test), `host/*` (`chat.readTask`, `chat.stopTask`), `ws-contract.ts` (`ide_chat_task_read {sessionId, taskId, kind}`, `ide_chat_task_stop {sessionId, taskId}`), shared/renderer types (`ChatItem.kind` gains `'task'` with `taskId`, `taskKind: 'agent'|'command'`, `status`; error items gain `signIn?: true`), `ChatView.tsx`.

**Interfaces:** stream `system/task_started` records the task, `system/task_notification` upserts `{kind:'task', id:'task:<task_id>:<uuid>', …}` and keeps `output_file`; `readTask` → `{kind:'command', text}` (last 64 KB of the output file) | `{kind:'agent', items}` (SDK `getSubagentMessages` when the SDK has it) | `{kind:'unavailable'}`; `stopTask` → `query.stopTask(id)`. `SIGN_IN_NEEDED = /isn’t signed in|couldn’t sign in|authentication_failed|not logged in|run \/login|invalid api key|oauth token.*expired|\b401\b/i` marks the error item; its "Sign in" button opens a plain terminal running `claude auth login` (`ide_terminals_create {command}`).

- [ ] Tests: a synthetic `task_started` + `task_notification` pair yields one task item; `readTask` with no file → unavailable; an auth-failure result → error item with `signIn`.
- [ ] UI: task rows with Read (output in a collapsible block) and Stop. Commit `feat(ide): chat background tasks and sign-in prompt`.

### Task 7: opencode plan limits

**Files:** `agents/opencode.ts` (`usageLimits()`), new pure `ide/opencode-limits.ts` (+test), `service.ts` `usageNow` (`opencode.limits`), shared/renderer types, `extras/UsageDialog.tsx`.

**Interfaces:** `opencodeLimits(raw: unknown): { workspace: string | null; usageURL: string | null; meters: { label: 'Rolling'|'Weekly'|'Monthly'; percent: number; limited: boolean; resetsAt: number }[]; budgets: { limit: number; spent: number; resetsAt: number; shared: boolean }[] } | null` from `client.experimental.usage.limits()` (`{data: UsageLimitsInfo | null}`); null when the service is down, not signed in to a Console workspace, or the call fails.

- [ ] Tests: Go meters mapped; budgets mapped; `{data:null}` → null; garbage → null.
- [ ] UI: meters like Claude's; the usage URL shown as text. Commit `feat(ide): opencode plan limits in Usage`.

### Task 8: Home project, badges, project editing and groups

**Files:** `packages/memory-engine/src/ide-store.ts` (+test: `ensureHomeProject(home)`), `apps/daemon/src/ide/boot.ts`, `service.ts` (`removeProject('home')` refused; `updateProject` validated), new `ide/project-patch.ts` (+test), `editor-contract.ts` / `git-contract.ts` (Home refuses tree-wide work), renderer `lib/ide-gradients.ts` (+test), `Sidebar.tsx`, new `components/ide/ProjectDialogs.tsx`, `styles/ide.css`.

**Interfaces:** `ensureHomeProject(home)`: id `home`, name `Home`, path `home`, colour `#94a3b8`, order below every other project, idempotent. `cleanProjectPatch(p): Partial<…>` keeps only `name` (1–80), `color` (`#rrggbb`), `groupId` (string|null), `badge` (trimmed, 2 chars, upper-case, '' → null), `packageManager`, `worktreeSetup`/`worktreeCleanup` (≤ 10,000); **never `path`**. `cleanGroupPatch(p)`: `name` 1–60, `gradient` = a built-in id (`sunset ocean forest violet peach cyber graphite ember`) or `custom:#rrggbb:#rrggbb`. Home: `ide_fs_list_files`, `ide_fs_search`, `ide_symbols_list`, `ide_git_*`, `ide_worktrees_*`, `ide_pr_*`, `ide_lsp_ensure` fail `code: 'home'` ("Home isn't a repository"). Renderer `gradientCss(id): string`.

- [ ] Tests: store home first and idempotent; patch cleaning (path dropped, bad colour dropped, badge `ab ` → `AB`); gradient validation and css.
- [ ] UI: project menu "Edit project…" (name, colour swatches, badge, group); badge chip on the row; "New group" (+) in the Projects header; group header painted with its gradient and a menu (Rename, Gradient…, Delete group). Home has no Remove/worktree items. Commit `feat(ide): home project, badges, project and group editing`.

### Task 9: Drag reordering

**Files:** new `renderer/lib/ide-reorder.ts` (+test), `Sidebar.tsx`, `styles/ide.css`.

**Interfaces:** `moveBefore(ids: string[], dragId: string, targetId: string | null): string[]` (null = end); `projectDrop(state, dragId, target: {groupId: string|null; beforeId: string|null}): { groupId?: string|null; ids: string[] } | null` (null for no-op: same place, Home, worktrees); same-project session reorder only. Drag data type `application/x-yuri-ide` = `{kind:'group'|'project'|'session', id}`.

- [ ] Tests: moves, no-ops (self, Home, worktree, cross-project session).
- [ ] UI: HTML5 drag on group headers, project rows and session rows with a drop line; sends `ide_groups_reorder`, `ide_projects_update {groupId}` + `ide_projects_reorder`, `ide_sessions_reorder`. Commit `feat(ide): drag to reorder groups, projects and sessions`.

### Task 10: Command palette, project picker, session picker

**Files:** new `renderer/lib/ide-palette.ts` (+test), new `components/ide/Palette.tsx`, `lib/ide-hotkeys.ts` (+test), `IdeShell.tsx`, `styles/ide-editor.css` (reuse `.ide-qo`).

**Interfaces:** `subsequenceScore(label, q): number | null`; `scoreCommand(cmd, q)`, `rankProjects(projects, q)`, `rankSessions(sessions, q, activeProjectId)` — the reference's scores, max 50 results. New hotkeys `commandPalette` Mod+Shift+P, `projectPicker` Mod+O, `sessionPicker` Mod+Shift+O (no conflicts with the defaults). The palette lists every IDE_HOTKEYS action except the 1–9 ones plus History/Plans/Usage/Extensions/Settings/Shortcuts/Add project/New group/Back to Yuri; the project picker switches to sessions when the query starts with `#`.

- [ ] Tests: ranking order (prefix < substring < subsequence), `#` mode, active project first; no default conflicts.
- [ ] Commit `feat(ide): command palette and project/session pickers`.

### Task 11: Parity re-check, live runs, docs, security review

- [ ] Walk §2 against the code; build anything small still missing, list the rest.
- [ ] Live: an opencode session in the IDE on the user's service (if `opencode serve --service` runs); a team task with two members on haiku.
- [ ] Docs: Phase 6 rows in the build log, a Phase 6 section + new Known limits in `docs/TESTING-yuri-ide.md`, CLAUDE.md rows/messages.
- [ ] Independent security review of the Phase 6 diff; apply fixes; final workspace typecheck/test/build; commit.
