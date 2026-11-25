# Yuri IDE — Phase 5 (the rest of parity) Implementation Plan

> **For agentic workers:** Implemented natively by Claude in this session (the user asked for the phases to run back
> to back; opencode delegation is off), task by task with TDD, one commit per reviewed task. Steps use checkbox
> (`- [ ]`) syntax.

**Goal:** Finish parity with the reference app: a session history browser (search, resume, delete) with automatic
session titles, the plans view, usage and plan limits, installed skills / plugins / MCP servers and plugin marketplaces,
zen mode, zoom, the full shortcut set with a cheatsheet and rebinding, desktop notifications, the dock badge, keep-awake
while agents work, auto-archive of idle sessions, an IDE settings dialog for all of it, and voice approval of `ide-` cards.

**Architecture:** Reading the agents' own files (`~/.claude/projects`, `~/.claude/plans`, `~/.claude/plugins`, `~/.claude.json`,
`~/.config/opencode`) and running their CLIs (`claude plugin …`, `claude mcp remove …`) happens in the daemon (`ide/history.ts`,
`ide/plans.ts`, `ide/usage.ts`, `ide/extensions/*`), reached through a new `ide/extras-contract.ts`. Claude plan limits come from
the Agent SDK's usage call in the session host (it already loads the SDK; no model call). The OS-level pieces (zoom, badge,
keep-awake, notifications) are small IPCs in Electron main driven by the renderer, which already knows every session's status.
Auto-archive is a daemon sweep. Voice approval extends the existing owner-only `answer_approval` path to `ide-` tool cards.

**Tech Stack:** TypeScript, Node `fs`/`readline`/`execFile`, Claude Code CLI, `@opencode/client`, Electron (`powerSaveBlocker`,
`app.setBadgeCount`, `webContents.setZoomFactor`, `Notification`), React 19 + zustand, vitest. No new dependencies.

**Spec:** `docs/superpowers/specs/2026-11-24-yuri-ide-design.md` (§2 History/plans/usage, Agent extensions, App; §5.5 voice
approval in the last phase; §6 phase 5). Conventions: the Phase 1–4 plans.

**Reference regions** (`~/Projects/yuri-ide-reference/app-out/`): main `cli/claude/{paths,history,installed-plugins,installed-items,
marketplace,update-check,plans,usage,usage-limits}.ts`, `session-title.ts`, `session-archive.ts`, `keep-awake.ts` (only its
`powerSaveBlocker` half), the badge/notification code in `ipc/app.ts`; renderer `lib/hotkeys.ts`, `hotkeyGroups.ts`,
`components/{HistoryModal,UsageModal,HotkeysModal,SettingsModal}.tsx`, `usage-modal/*`, `workspace-modal/*`, `agent/PlanPanel.tsx`,
`lib/{notify,osNotify}.ts`.

## Global Constraints

- The reference app's name/author/bundle id appear nowhere. Gate: `git grep -n -i -F -f ~/Projects/yuri-ide-reference/forbidden-names.txt`
  prints nothing before every commit.
- No cost is invented: tokens are counted from transcripts; dollars only where the agent itself reports them (opencode's per-message
  `cost`). The reference's price table is NOT ported. Yuri's spend ledger is NOT reused: it feeds Yuri's own daily-budget gate, and
  the user's IDE work must not trip it (Phase 5 decision).
- Agent CLIs run only on the user's click, via `execFile` argv (`claude plugin install <ref> -s <scope>` …), never a shell string;
  refs, names and scopes validated before argv (`^[A-Za-z0-9][A-Za-z0-9._@/:+-]{0,200}$`, scope ∈ user|project|local). Marketplace
  sources are one argv element. 5 min timeout for install/update, 2 min otherwise; child env = `ideChildEnv` + `AGENT_WATCH_SKIP=1`.
- Reads outside project roots only from the allowlist: `~/.claude/{projects,plans,skills,plugins}`, `~/.claude.json`, `~/.claude/settings.json`,
  `~/.config/opencode`. Deleting a user skill or history transcript goes to the Trash (main's `ide-trash`), never `rm`.
- Voice approval: owner-only, fresh voiceprint, never "always", the same `voiceApprovalCheck`; the switch is the notch's
  `voiceApprovals` setting. Plan limits: no model call. No Gemini call anywhere.
- Colours only from `styles/base.css` tokens; dark only. Checks per touched package: `typecheck` → `test` → `build`.

## Review Focus

1. A plugin ref / marketplace name like `--help` or `x; rm -rf ~` → refused before argv (Task 4 test `refuses option-like refs`).
2. History delete of a resume id with `../` or a project whose slug matches another folder's prefix → refused / only that folder's
   transcript (Task 1 tests `refuses unsafe ids`, `does not match a longer sibling folder`).
3. A session the user is still in (live PTY / chat / task member / pinned) → never auto-archived (Task 5 test).
4. Voice "approve" from someone who is not the owner, or "always" → refused with the existing spoken reasons (Task 6 tests).
5. Notifications while the IDE window is focused, or for the session in view → none (Task 5 renderer test `notifyFor`).

---

### Task 1: History browser, session titles (daemon + contract)

**Files:** Create `apps/daemon/src/ide/history.ts` (+ test), `ide/extras-contract.ts` (+ test). Modify `ws-contract.ts`,
`service.ts` (resume from history; title sync timer), `packages/shared-types/src/ide.ts` (`IdeHistoryEntry`).

**Produces:** `IdeHistoryEntry { adapterId: 'claude' | 'opencode'; resumeId: string; title: string; firstAt: number; lastAt: number;
events: number; cwd: string | null; open: boolean }`. `listClaudeHistory(projectPath, {query?, home?})` (port: folder slug match with
`-` wildcard only at the prefix boundary, header scan of 120 lines, `customTitle` › `aiTitle` › first user text with tags stripped,
query = substring of any line, cwd must be inside the project); `claudeTranscriptTitle(cwd, resumeId)`; `claudeTranscriptPath`
(ids `^[A-Za-z0-9_-]+$`). opencode history via the user's service (`session.list` filtered to the folder, top-level only).
Contract: `ide_history_list {projectId, query?}` → `IdeHistoryEntry[]` (both agents, newest first, `open` = an IDE session already
has it), `ide_history_resume {projectId, adapterId, resumeId, view?}` → `IdeSession` (re-opens the existing IDE session when there is
one), `ide_history_trash_target {projectId, resumeId}` → path for main's Trash. `IdeService` polls live Claude sessions' transcripts
every 2.5 s and renames sessions the user has not named (`customTitle`/`aiTitle`).

- [ ] Tests: `lists a project's Claude sessions with titles`, `query matches any line`, `does not match a longer sibling folder`,
  `refuses unsafe ids`, `resume re-opens the existing session`, `titles follow the transcript unless the user named it`.
- [ ] Implement; daemon IDE tests, typecheck, commit `feat(ide): session history and titles`.

### Task 2: Plans and usage (daemon + host + contract)

**Files:** Create `ide/plans.ts`, `ide/usage.ts` (+ tests). Modify host `main.ts` (`usage.limits` op), `extras-contract.ts`.

**Produces:** `ide_plans_list` → `{name, path, mtime, title}[]` from `~/.claude/plans/*.md`; `ide_plans_read {name}` → markdown (name
`^[A-Za-z0-9._-]+\.md$`). `ide_usage {}` → `{claude: {totals, byModel[], daily[30], sessions, firstAt, lastAt, limits}, opencode:
{sessions: [{sessionId, title, tokens, costUsd}], totalCostUsd} | null}`: Claude tokens summed from assistant `usage` lines, de-duped by
`message.id:requestId`, `<synthetic>` skipped, no cost; limits from the host's `usage.limits` (SDK `usage_EXPERIMENTAL…` with a silent
prompt, 30 s cap; null when unavailable); opencode tokens + cost as its messages report them, for the IDE's opencode sessions only.

- [ ] Tests: `sums tokens per model and day, once per message`, `never prices a model`, `plans list and read refuse other names`,
  `opencode usage sums the service's own cost`.
- [ ] Implement; commit `feat(ide): plans and usage`.

### Task 3: Installed items and marketplaces (daemon + contract)

**Files:** Create `ide/extensions/{claude,opencode,cli}.ts` (+ test). Modify `extras-contract.ts`.

**Produces:** `ide_ext_list {projectId, agent, section: 'skills'|'plugins'|'mcp'|'agents'}` → `{global, project, groups?}` items
`{id, name, description, version?, enabled, sourcePath?, canDelete, canToggle}` (Claude: skills incl. plugin skill groups, plugins with
enabled state from settings.json, MCP from `~/.claude.json` + `.mcp.json`, agents from `~/.claude/agents` and `.claude/agents`; opencode:
agents and commands from `~/.config/opencode/{agent,agents,command}` and the project's `.opencode/`, MCP from the service's `mcp.list`).
Actions (Claude CLI, on click): `ide_ext_plugin {action: 'enable'|'disable'|'uninstall'|'update', ref}`, `ide_ext_mcp_remove {name,
scope, projectId}`, `ide_ext_trash_target {projectId, sourcePath}` (user skills/agents only), `ide_market_list`, `ide_market_add
{source, scope}`, `ide_market_remove {name}`, `ide_market_update {name?}`, `ide_market_install {ref, scope}`, `ide_market_updates` →
`{ref, latestVersion, updateAvailable}[]` (port of the update check; git fetch is read-only).

- [ ] Tests (fake `run`): `lists skills, plugin skill groups and MCP from fixture homes`, `refuses option-like refs`, `install passes
  ref and scope as separate argv`, `trash target only for user skills`, `update check compares versions`.
- [ ] Implement; commit `feat(ide): installed items and marketplaces`.

### Task 4: Renderer — history, plans, usage, extensions views

**Files:** Create `components/ide/extras/{HistoryDialog,PlansPanel,UsageDialog,ExtensionsDialog}.tsx`, `lib/ide-extras.ts` (+ test),
`styles/ide-extras.css`. Modify `ide-panels.ts` (`plans` panel), `Workspace.tsx`, `IdeShell.tsx` (title-bar menu: History, Plans, Usage,
Extensions, Settings, Shortcuts).

Matches the reference: History (project picker, search, rows with title / relative time / events / agent, Resume, Open if already open,
Delete → Trash after a confirm); Plans (list + markdown); Usage (per agent: totals, by model, 30-day bars, limit gauges with reset text,
"Plan limits aren't available" when null); Extensions (tabs Skills / Plugins / MCP / Agents, scope sections, enable switch, Delete /
Uninstall / Update, Marketplaces with Add / Update / Remove and per-plugin Install, "Check for updates").

- [ ] Tests (pure helpers): `relative time`, `formats token counts`, `groups history by day`, `gauge tone by percent`.
- [ ] desktop-ui typecheck, test, build; commit `feat(ide): history, plans, usage and extensions views`.

### Task 5: App chrome — zen, zoom, shortcuts, notifications, badge, keep-awake, auto-archive, settings

**Files:** Create `lib/ide-hotkeys.ts` (+ test), `lib/ide-notify.ts` (+ test), `components/ide/extras/{ShortcutsDialog,SettingsDialog}.tsx`,
`apps/desktop-ui/src/main/ide-os.ts` (+ test), `apps/daemon/src/ide/archive.ts` (+ test). Modify main `index.ts`, preload, `IdeShell.tsx`,
`stores/mode.ts` or a new IDE UI store, `service.ts` (sweep), shared `IdeSettings` (`autoArchive`, `keepAwake`, `notifyDone`,
`notifyNeedsYou`, `zoom`, `hotkeys`).

**Produces:** `IDE_HOTKEYS` (the reference's set: project/session 1–9, new session ⌘N, new task ⌘⇧T, new terminal ⌃\`, toggle terminal
⌘J, close tab ⌘W, archive session ⌘⇧W, pin ⌘\\, next/prev tab ⌘]/⌘[, next/prev project ⌘⇧J/K, quick open ⌘P, search ⌘⇧F, zen ⌘⌥Z,
sidebars ⌘B / ⌘⌥B, run script ⌘⌥R, shortcuts ⌘/, zoom ⌘= ⌘- ⌘0, settings ⌘,, back to Yuri ⌘⇧Y), `matchHotkey(e, binding)`,
`resolveHotkeys(overrides)`, conflicts reported. `notifyFor(prev, next, {focused, viewing})` → `done | needs-you | null`.
Main IPC: `ide-zoom {factor}` (0.5–2), `ide-badge {count}`, `ide-keep-awake {on}` (powerSaveBlocker `prevent-app-suspension`,
released 60 s after the last session stops), `ide-notify {title, body}`. Daemon `sweepIdleSessions(now)`: archive after 5 days idle,
not pinned / live / on a live task, hourly, only when `autoArchive`.

- [ ] Tests: `matches bindings with Mod`, `overrides replace defaults and report conflicts`, `notifyFor done and needs-you, not when
  focused`, `keep-awake holds while working and releases after grace`, `sweep archives only idle, unpinned, stopped sessions`.
- [ ] All three packages' checks; commit `feat(ide): zen, zoom, shortcuts, notifications, badge, keep-awake, auto-archive`.

### Task 6: Voice approval of `ide-` cards

**Files:** Modify `apps/daemon/src/notch/voice-approval.ts` (+ test), `server.ts`.

**Produces:** `answerApproval` accepts `ide-` ids as well as `aw-`; `newestPending` = the newest of the notch's and the IDE's pending
TOOL approvals (questions/plans/forms stay on screen); `reply` routes `ide-` ids to `IdeApprovals.reply(id, 'once'|'reject')`.

- [ ] Tests: `approves an ide- card for the owner`, `refuses always and non-owners for ide- cards`, `never answers an ide- question`.
- [ ] Commit `feat(ide): voice approval of ide cards`.

### Task 7: Parity pass, review, docs

- [ ] Walk the §2 checklist against the code; build what is small, list the rest in TESTING "Known limits".
- [ ] Independent review of the Phase 5 daemon + main diff; fix findings.
- [ ] Build log Phase 5 rows + final summary; TESTING Phase 5 walk; CLAUDE.md rows; full checks; commit.
