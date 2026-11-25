# Yuri IDE — Phase 3 (git, worktrees, pull requests, terminals) Implementation Plan

> **For agentic workers:** Implemented natively by Claude in this session (the user asked for the phases to run back
> to back; opencode delegation is off), task by task with TDD, one commit per reviewed task. Steps use checkbox
> (`- [ ]`) syntax.

**Goal:** Give Yuri IDE the reference app's git panel (status, stage/unstage/discard, commit with an AI message,
push/pull/fetch, branches, graph with per-commit files, stash), worktrees (list, create with suggested names, remove
with the cleanup script first, sync, `.worktreeinclude`, setup/cleanup scripts), GitHub pull requests through the
user's `gh`, and plain terminals with detected project scripts.

**Architecture:** git, gh and the worktree/script logic live in the daemon (`apps/daemon/src/ide/git/*`,
`ide/github.ts`, `ide/scripts/*`), reached through a new `ide/git-contract.ts` (dispatched like the editor's, answered
by `ide_result`). Plain terminals are store rows (`ide_terminals`) whose PTYs run in the existing session host under
their own id (`t_…`), so they survive daemon restarts and reuse `ide_subscribe` / `ide_pty*`. The renderer replaces
Phase 2's Changes panel with the Git panel, adds PR and commit-diff tabs to the dockview workspace, and a bottom
terminal panel with a script palette.

**Tech Stack:** TypeScript, Node `execFile`, git, the GitHub CLI `gh` (user-installed, user-authenticated), node-pty
(in the host), React 19 + zustand, dockview, Monaco diff, xterm, vitest. No new dependencies.

**Spec:** `docs/superpowers/specs/2026-11-24-yuri-ide-design.md` (§2 Git, Worktrees, Pull requests, Terminals and
scripts; §5.2; §5.9; §6 phase 3). Conventions as in the Phase 1/2 plans.

**Reference regions** (`~/Projects/yuri-ide-reference/app-out/`): main `src/main/{git,git-worktree,worktree-setup,
worktree-sync,github}.ts`, `cli/claude/{commit-message,pull-requests}.ts`, `language/*`, `ipc/{worktrees,pull-requests,
project-scripts,pty}.ts`, `TerminalsCreate` in `ipc/sessions.ts`; renderer `components/git-panel/*`,
`components/sidebar/GitView.tsx`, `components/pull-request/*`, `hooks/useAgentHandoff.ts`, `components/CreateWorktreeDialog.tsx`,
`components/{TerminalPanel,TerminalTab,RunScriptButton,RunScriptPaletteModal}.tsx`, `terminal-panel/TerminalRail.tsx`.

## Global Constraints

- The reference app's name/author/bundle id appear nowhere (incl. script env names, brief folders, comments). Gate:
  `git grep -n -i -F -f ~/Projects/yuri-ide-reference/forbidden-names.txt` prints nothing before every commit.
- git and gh run through `execFile` with argv arrays, never a shell string; file paths after `--`; user text (commit
  message, PR comment/review body) as one argv element in `--flag=value` form or `-f key=value`, never parsed as an
  option. Every child gets `ideChildEnv()`; gh also `GH_PROMPT_DISABLED=1 GH_NO_UPDATE_NOTIFIER=1 NO_COLOR=1`.
- Inputs validated before argv: commit hashes `/^[0-9a-f]{7,64}$/i`; stash refs `/^stash@\{\d{1,4}\}$/`; branch names
  via `git check-ref-format --branch` and never starting with `-`; PR numbers positive integers; thread ids
  `/^[A-Za-z0-9_=-]{1,200}$/`.
- Writes only inside registered project roots/worktrees (worktrees go to `<root>/.worktree/<dir>`; brief and setup files
  go in the repo's git dir under `yuri-ide/`). Nothing runs on the user's repos except what the user clicked: no
  auto-commit, auto-push, auto-fetch. (Status polling is read-only.)
- Script env names: `YURI_IDE_ROOT_PATH`, `YURI_IDE_WORKTREE_PATH`, `YURI_IDE_WORKTREE_BRANCH` (pass `ideChildEnv`).
- AI commit message: `claude -p --model haiku --max-turns 1 --output-format text --tools "" --strict-mcp-config
  --session-id <uuid>` through the user's login shell, prompt on stdin, 60 s timeout, `AGENT_WATCH_SKIP=1
  ECC_GATEGUARD=off`, transcript file removed afterwards. No Gemini call anywhere.
- Colours only from `styles/base.css` tokens; dark only. Checks per touched package: `typecheck` → `test` → `build`;
  rebuild `@yuri/shared-types` and `@yuri/memory-engine` before the daemon.

## Review Focus

1. A branch name or path that looks like an option (`-D`, `--upload-pack=x`) reaching git → refused or treated as a
   path (Task 1 test `checkout refuses option-like names`; existing `stages a file named like an option`).
2. Removing a worktree whose cleanup script fails or whose folder has changes → the worktree and its project are kept;
   dirty asks before `--force` (Task 3 tests `remove keeps the worktree when cleanup fails`, `remove reports dirty`).
3. A PR comment body starting with `-` or `--body` → posted as text, never read as a gh flag (Task 4 test
   `comment passes the body as one --body= arg`).
4. A remote branch picked in the branch menu → a local branch tracking it, not a new branch off HEAD (Task 1 test
   `checkout of a remote branch tracks it`; the reference created it from HEAD).
5. A `.worktreeinclude` naming `../secrets`, an absolute path, a glob or `.git` → skipped; only gitignored entries are
   copied (Task 3 test `parseIncludeFile drops unsafe entries`).

---

### Task 1: Git core — commit, remotes, branches, graph, commit files, stash (daemon)

**Files:** Modify `packages/shared-types/src/ide.ts`, `apps/daemon/src/ide/git/git.ts`, `git.test.ts`.

**Interfaces — Produces (shared-types):**
```ts
export interface IdeGitOpResult { ok: boolean; output: string }
export interface IdeGitBranches { current: string | null; local: string[]; remote: string[] }
export interface IdeGitRef { name: string; kind: 'head' | 'branch' | 'remote' | 'tag' }
export interface IdeGitCommit { hash: string; shortHash: string; author: string; email: string; ts: number; subject: string; parents: string[]; refs: IdeGitRef[] }
export interface IdeGitGraph { commits: IdeGitCommit[]; hasMore: boolean }
export interface IdeCommitFile { status: string; path: string; oldPath?: string }
export interface IdeStashEntry { ref: string; index: number; branch: string | null; subject: string; ts: number }
```
**Produces (git.ts):** `stageAll(root)`, `commit(root, message, {amend?}): Promise<{ok; message}>` (empty message →
`{ok:false, message:'Write a commit message'}`), `push(root, setUpstream): Promise<IdeGitOpResult>` (`push -u origin
HEAD` | `push`), `pull(root)` (`pull --ff-only`, then on "no tracking information" set upstream to `origin/<branch>`
if it exists and retry — reference wording kept), `fetchAll(root)` (`fetch --all --prune`), `listBranches(root)`,
`checkout(root, name, {create?: boolean; remote?: string}): Promise<IdeGitOpResult>` (`remote` must be one of
`listBranches().remote` → `checkout --track <remote>`; `create` → `checkout -b <name>`; else `checkout <name>`; names
checked with `check-ref-format --branch`), `parseRefs(raw)`, `getGraph(root, limit ≤ 2000)`, `commitFiles(root,
hash)`, `fileVersions(root, p, staged, opts?: {commit?: string; oldPath?: string})` (commit → `commit^` vs `commit`),
`parseStashList(raw)`, `listStash`, `stashPush(root, message?, includeUntracked = true)`, `stashApply|stashPop|
stashDrop(root, ref)`. Remote ops return `{ok, output}` (stdout + stderr) instead of throwing.

- [ ] Tests (temp repo `git init -b main`, one commit; a bare repo as `origin` for remotes): `commit creates a commit
  and refuses an empty message`, `push -u publishes and pull --ff-only fast-forwards`, `pull sets the upstream when
  origin/<branch> exists`, `fetch prunes`, `listBranches splits local and remote and skips origin/HEAD`, `checkout
  creates, switches and refuses option-like names` (`-D`, `--orphan`), `checkout of a remote branch tracks it`
  (upstream = `origin/feature`), `getGraph returns parents and refs with hasMore`, `parseRefs reads HEAD ->, tags,
  remotes`, `commitFiles lists renames`, `fileVersions for a commit`, `stash push/list/apply/pop/drop`, `stash refuses a
  bad ref`.
- [ ] FAIL → implement → PASS; build shared-types; commit `feat(ide): git commit, remotes, branches, graph and stash`.

### Task 2: AI commit message (daemon)

**Files:** Create `apps/daemon/src/ide/git/commit-message.ts`, `commit-message.test.ts`.

**Interfaces:** `commitMessagePrompt(diff: string, branch: string): string` (the reference's one-line instruction,
diff cut at 60,000 chars with `... [diff truncated]`); `collectDiff(root): Promise<string>` (staged diff; else `diff
HEAD` + untracked list); `stripCodeFence(raw)`; `generateCommitMessage(root, d: {spawn?: typeof spawn; claude?: () =>
string | null; home?: string}): Promise<{ok: boolean; message: string}>` — "Not a git repository", "No changes to
summarize.", "Install Claude Code to generate commit messages." when `claude` is not found, "Claude returned an empty
response."; removes `~/.claude/projects/<slug>/<uuid>.jsonl` after (via `claudeProjectSlug` from
`@yuri/agent-watch/node`).

- [ ] Tests (spawn injected; a fake child writing to stdout): `prompt holds the branch and truncates long diffs`,
  `argv uses haiku, no tools, the prompt on stdin`, `strips a code fence`, `no changes → No changes to summarize.`,
  `missing claude → install message`, `non-zero exit → its stderr`, `removes the transcript file`.
- [ ] FAIL → implement → PASS; commit `feat(ide): AI commit message with Claude`.

### Task 3: Worktrees — list, suggest, create, remove, include, scripts, sync (daemon)

**Files:** Modify `ide/git/worktree.ts`, `worktree.test.ts`, `ide/service.ts`, `service.test.ts`,
`packages/memory-engine/src/ide-store.ts` (+ test); create `ide/git/worktree-setup.ts`.

**Interfaces — shared-types:** `IdeWorktree { path; branch: string | null; head: string | null; isMain; isLocked;
isPrunable }`, `IdeWorktreeSuggestion { path; branch; baseBranch: string | null; unavailableBranches: string[] }`.
**worktree.ts:** `parseWorktreeList(raw)`, `listWorktrees(root)`, `branchToDirName(b)`, `suggestWorktree(root)`
(`wt-1`, `wt-2`… free as branch and folder), `addWorktree(root, o: {branch: string; newBranch: boolean; base?:
string}): Promise<{ok:true; path; branch; copied?: string[]} | {ok:false; error}>` (folder `.worktree/<dir>`; existing
branch → `worktree add <path> <branch>`; base validated), `removeWorktree(root, wtPath, force)` → `{ok} | {ok:false;
error; dirty}`, `pruneWorktrees(root)`. **worktree-setup.ts:** `parseIncludeFile(raw)`, `copyWorktreeIncludes(root,
wt)` (only `check-ignore`d entries, no overwrite), `scriptEnv(rootPath, wt, branch)`, `prepareSetupCommand(project,
wt, branch): Promise<string | null>` (writes `<git-dir>/yuri-ide/worktree-setup.sh`, 0700, `set -e` + exports; returns
`/bin/bash '<file>'`), `runCleanupScript(project, wtPath, branch, d?: {exec?})` (bash `-c`, cwd = worktree, 120 s,
output tail 2,000 chars). **Store:** `syncWorktreeProjects(parentId, linked: {path; branch: string | null}[]):
{added: IdeProject[]; removed: string[]}` (children not in the list removed with their sessions; new ones named by
branch, colour/group/package manager of the parent). **Service:** `createWorktree(projectId, o)` → `{project,
setupCommand, copied}` (the root project's scripts; a child id resolves to its parent), `removeWorktreeProject(id,
force)` (cleanup first — failure keeps it: "The cleanup script failed, so the worktree was kept.\n<output>"; stops
its sessions and terminals; `editor.forgetProject`; `git worktree remove`; prune; sync), `syncWorktrees(projectId |
null)`; `removeProject(id)` of a worktree child = `removeWorktreeProject(id, false)`; the Phase 2
`createWorktreeProject(projectId, name)` becomes `createWorktree(projectId, {branch: name, newBranch: true})`.

- [ ] Tests: `parseWorktreeList marks main, locked and prunable`, `suggestWorktree skips taken branches and folders`,
  `addWorktree on an existing branch`, `copies gitignored includes only`, `parseIncludeFile drops unsafe entries`
  (`../x`, `/abs`, `*.env`, `.git/config`, `!neg`), `prepareSetupCommand writes the script with the env`,
  `runCleanupScript reports failure output`; store `syncWorktreeProjects adds and removes children`; service
  `remove keeps the worktree when cleanup fails`, `remove reports dirty`, `removing a worktree project removes the git
  worktree`, `sync registers worktrees made outside Yuri`.
- [ ] FAIL → implement → PASS; build memory-engine; commit `feat(ide): worktrees with setup and cleanup scripts`.

### Task 4: GitHub pull requests via `gh` (daemon)

**Files:** Create `apps/daemon/src/ide/github.ts`, `github.test.ts`, `ide/__fixtures__/gh/{pr-view.json,
pr-detail.json,extras.json}` (synthetic, shaped like gh's `--json` output).

**Interfaces — shared-types:** `IdePrState = 'open'|'draft'|'merged'|'closed'`, `IdePrChecks = 'passing'|'failing'|
'pending'|'none'`, `IdePrCheck {name; status: 'passing'|'failing'|'pending'|'skipped'; url: string | null}`,
`IdePrSummary {number; title; url; state; checks; headRefName; baseRefName}`, `IdePrComment {id; author; body;
createdAt; url}`, `IdePrThread {id; path; line: number | null; side: 'left'|'right'; resolved; outdated; canResolve;
canReply; diffHunk; comments: IdePrComment[]}`, `IdePrReview {id; author; state; body; submittedAt}`, `IdePrDetail =
IdePrSummary & {body; author; createdAt; updatedAt; additions; deletions; reviewDecision; reviewers; labels; checkList;
comments; reviews; threads; files: {path; additions; deletions}[]; headOid; diff: {base; head} | null; mergeMethods:
('squash'|'merge'|'rebase')[]; mergeBlockReason: string | null; viewerIsAuthor}`, `IdeActionResult = {ok:true} |
{ok:false; error}`. **github.ts** (every function takes `gh: GhRun = runGh` last, `type GhRun = (cwd, args) =>
Promise<{stdout; stderr; code}>`): `lookupPullRequest(root)` → `{available; pr: IdePrSummary | null}`,
`getPullRequestDetail(root, n)`, `getPullRequestDiff(root, n, range?)` → `{ok; patch} | {ok:false; error}`,
`getPullRequestCheckLogs(root, checks)` (≤ 5, `excerptLog`), `writeAgentBrief(root, slug, content)` →
`<git-dir>/yuri-ide/briefs/<slug>.md`, `commentOnPullRequest`, `commentOnPullRequestLine(root, n, {commitId; path;
line; side; body})`, `replyToThread`, `setThreadResolved`, `reviewPullRequest(root, n, verdict: 'approve'|
'request-changes'|'comment', body)`, `mergePullRequest(root, n, method)` (re-reads the merge state, refuses with
`mergeBlockReason`), `mergeBlockReason(pr)`, `toCheck`, `rollup`, `excerptLog`, `sessionPullRequestUrls(cwd,
resumeId, home?)` (Claude transcript `pr-link` lines, mtime/size cache).

- [ ] Tests (fake `gh`): `lookup maps state, draft and checks rollup`, `no PR → available, null`, `detail joins review
  threads and merge methods`, `merge refuses a draft / conflicting / no-permission PR with the reason`, `comment passes
  the body as one --body= arg` (body `--repo evil/x`), `line comment uses -f/-F fields and the remembered host`,
  `reply/resolve run graphql mutations and surface errors`, `check logs keep error lines and the tail`, `writeAgentBrief
  sanitises the slug and writes under the git dir`, `refuses a non-integer PR number`, `sessionPullRequestUrls reads
  pr-link lines`.
- [ ] FAIL → implement → PASS; commit `feat(ide): pull requests through gh`.

### Task 5: Plain terminals and project scripts (store, scripts, service)

**Files:** Modify `packages/memory-engine/src/{db,ide-store}.ts` (+ test), shared-types `ide.ts`, `ide/service.ts`
(+ test); create `apps/daemon/src/ide/scripts/{launch-config,node,go,java,registry}.ts`, `scripts/scripts.test.ts`.

**Interfaces — shared-types:** `IdeTerminal {id; projectId; name; cwd; command: string | null; scriptName: string |
null; createdAt}`; `IdeState.terminals: IdeTerminal[]`; `IdeScript {name; command}`, `IdeProjectScripts {kind:
'nodejs'|'go'|'java'; scripts: IdeScript[]; install: {label; command}; clean: {label; command}; packageManager?;
detectedPackageManager?; runtime?: {label; detail?; missing?}}`. **Store:** table `ide_terminals (id, project_id,
name, cwd, command, script_name, created_at)`; `addTerminal(t)` (id `t_` + 8 chars), `renameTerminal`,
`removeTerminal`, removed with their project. **Scripts:** `readProjectScripts(path, {packageManagerOverride?}):
IdeProjectScripts | null` (node first, then go, then java — the reference providers, incl. `.vscode/launch.json`,
Makefile targets, Maven/Gradle wrappers and the JDK from `.java-version`/`.sdkmanrc`/`.tool-versions`/pom/gradle).
**Service:** `createTerminal({projectId, name?, cwd?, command?, scriptName?})` (cwd clamped inside the project; plain →
login shell `-i -l`; command → login shell `-i -l -c 'exec <command>'`; starts the PTY in the host), `openTerminal(id)`
(starts it again when the host has no PTY for it), `renameTerminal`, `removeTerminal` (stop + delete),
`restartTerminal(id)` (stop, start again — "re-run" for scripts). Project and worktree removal stop and delete theirs.

- [ ] Tests: store `terminals round-trip and go with their project`; scripts `node detects pnpm/yarn/bun and the
  override`, `go merges launch configs, Makefile targets and standard tasks`, `maven uses mvnw and spring-boot`, `gradle
  under the project's JDK`, `stripJsonc keeps // inside strings`; service `createTerminal starts a login shell in the
  host`, `a script terminal runs exec <command>`, `cwd outside the project falls back to the root`, `removeTerminal
  stops the pty`.
- [ ] FAIL → implement → PASS; commit `feat(ide): plain terminals and project scripts`.

### Task 6: The git/worktree/PR/terminal WS contract and wiring (daemon)

**Files:** Create `apps/daemon/src/ide/git-contract.ts`, `git-contract.test.ts`; modify `ide/ws-contract.ts`
(dispatch + drop `ide_worktree_create`), `ide/boot.ts` (sync all worktrees after start), `CLAUDE.md` (map + messages).

**Interfaces:** `GIT_TYPES` and `gitRequest(svc, payload)`, all answered by `ide_result`:
`ide_git_{stage_all,commit {message, amend?},generate_message,push {setUpstream},pull,fetch,branches,checkout {branch,
create?, remote?},graph {limit},commit_files {hash},stash_list,stash_push {message?},stash_apply|stash_pop|stash_drop
{ref}}` ({projectId} on each); `ide_git_file_versions` gains `commit?`, `oldPath?`; `ide_worktrees_{list,suggest}
{projectId}`, `ide_worktrees_create {projectId, branch, newBranch, base?}` → `{project, setupCommand, copied}`,
`ide_worktrees_remove {projectId, force?}`, `ide_worktrees_sync {projectId|null}`; `ide_pr_{lookup {projectId},
session_links {sessionIds}, detail {projectId, number}, diff {projectId, number, range?}, check_logs {projectId,
checks}, write_brief {projectId, slug, content}, comment, line_comment, reply {threadId, body}, resolve {threadId,
resolved}, review {number, verdict, body}, merge {number, method}}`; `ide_terminals_{create {projectId, name?, cwd?,
command?, scriptName?}, open {id}, rename {id, name}, remove {id}, restart {id}}`; `ide_scripts_read {projectId}`.
git/gh results that are `{ok:false}` are DATA; unknown project → `IdeError('not_found')`.

- [ ] Tests: `routes git requests to the project root`, `validates refs before git runs` (stash ref `stash@{0}; rm`),
  `worktrees_create returns the setup command`, `terminal requests reach the service`, `unknown project fails
  not_found`.
- [ ] daemon typecheck/test/build; commit `feat(ide): git, worktree, PR and terminal contract`.

### Task 7: Renderer foundation — types, pure helpers

**Files:** Modify `renderer/lib/ide-types.ts` (mirror Tasks 1–5), `lib/ide-panels.ts` (+ test); create
`lib/ide-graph.ts`, `lib/ide-pr.ts`, `lib/ide-scripts.ts` (+ tests); extend `lib/ide-git.ts` (+ test).

**Interfaces:** panels — `OpenRequest` gains `{kind:'diff'; …; commit?: string; oldPath?: string}` (commit diffs:
`diffPanelId` keyed by commit), `{kind:'pr'; projectId; number}` (`pr:<projectId>:<n>`), `{kind:'terminal';
terminalId}` (`terminal:<id>`). `buildGraphRows(commits)` (the reference lane layout: `{commit, column, color,
through, incoming, outgoing, width}`). `ide-git`: `groupFiles(files)`, `branchMatch(query, branches)` → `{local?:
string; remote?: string}` (exact local, else remote whose name after `origin/` matches), `syncAction(status, staged,
message)` → `'commit'|'publish'|'sync'`, `relativeShort(ts, now)`. `ide-pr`: `STATE_LABEL`, `CHECKS_LABEL`,
`buildReviewBrief(pr, threads)`, `buildChecksBrief(pr, logs)` (reference text), `parsePatch(patch)` → files with
hunks/lines (old/new numbers, kind), `pickHandoffTarget(sessions, raisedBy, prUrl)`. `ide-scripts`: `filterScripts(q,
scripts)`, `terminalTitle(t)`.

- [ ] Tests: `graph rows: linear history`, `… a merge opens and closes a lane`, `branchMatch prefers local`,
  `syncAction publish/sync/commit`, `review brief quotes comments as untrusted feedback`, `checks brief handles a
  missing log`, `parsePatch numbers lines across hunks`, `panel ids round-trip for pr, terminal and commit diffs`,
  `handoff prefers the session that raised the PR`.
- [ ] typecheck/test; commit `feat(ide): renderer git, PR and terminal helpers`.

### Task 8: The Git panel (replaces the Changes panel)

**Files:** Create `components/ide/git/{GitPanel,BranchBar,BranchPicker,GitActionsMenu,CommitForm,GraphSection,
PullRequestBar}.tsx`, `styles/ide-git.css`; modify `IdeShell.tsx` (right panel = `GitPanel`), `DiffPanel.tsx` (commit
mode: read-only, title `<file> @ <short>`), `ChangesPanel.tsx` → kept as the Staged/Changes list component used by
`GitPanel` (shared-folder banner stays).

**Behaviour (reference copy):** BranchBar — branch button ("Switch branch", `↑n ↓n`) opening the picker ("Search or
create branch…", Local / Remote lists, "current", Enter creates after "Create branch "x"?"); Git actions menu (Fetch,
Pull, Push, Stash changes (prompt "Optional message — leave blank to use the default WIP label."), Stashes ▸ entry ▸
Apply / Pop / Drop (confirm "This deletes the stash entry. Cannot be undone.")). Toasts in the panel: "<Op> succeeded"
/ "<Op> failed" with ≤ 12 output lines. PullRequestBar under it (`#n title`, checks dot) → opens the PR tab. Sections
Staged / Changes (Phase 2 rows; "Working tree is clean."). Graph section (collapsible, persisted, 100 a page, "Load
more", rows with lane SVG in token colours, ref badges, relative time, click expands the commit's files → commit
diff tab; context menu Copy Commit Hash / Copy Commit Message). Commit form: auto-growing textarea "Commit message"
(5 lines), ✦ "Generate commit message with AI" (disabled with "Stage changes to generate a commit message"),
Commit / "Publish Branch" / "Sync Changes ↑n ↓n". Drafts per project survive tab switches (store).

- [ ] Manual check in `pnpm dev` (no new unit tests: logic lives in Task 7); typecheck/test/build; commit
  `feat(ide): git panel with branches, graph, stash and AI commit`.

### Task 9: Worktree UI

**Files:** Create `components/ide/{CreateWorktreeDialog,ProjectScriptsDialog}.tsx`; modify `Sidebar.tsx` (project
row menu: New Worktree…, Setup and cleanup…, Sync worktrees; worktree row: Delete worktree…), `NewSessionDialog`
(worktree option uses `ide_worktrees_create`).

**Behaviour:** Create dialog — suggested branch `wt-N` + path `.worktree/<dir>`, New branch / Existing branch, base
branch shown, "Create worktree"; on success the new project is listed and, when the parent has a setup script, a
terminal named "Worktree setup" opens running `setupCommand`; `copied` entries listed in a notice. Delete —
"Delete worktree…" confirm; `dirty` → second confirm "Discard and delete"; cleanup failure shown in full.
Setup and cleanup dialog — two textareas (bash, run in the worktree with `YURI_IDE_*` env) → `ide_projects_update`.

- [ ] typecheck/test/build; commit `feat(ide): worktree create, delete and scripts UI`.

### Task 10: Pull request tab

**Files:** Create `components/ide/pr/{PullRequestPanel,PullRequestConversation,PullRequestThread,PullRequestComposer,
PullRequestMergeBox,PullRequestDiff,PullRequestMarkdown}.tsx`, `styles/ide-pr.css`; modify `Workspace.tsx` (panel
`pr`), `stores/ide.ts` (`pullRequests: Record<projectId, IdePrSummary | null>`, `refreshPullRequest(projectId)`).

**Behaviour (reference):** header "Pull request #n", agent target picker, Refresh, Open in browser; title, state,
author, head → base, labels; tabs Conversation (Description, comments, reviews, threads with Reply… / Resolve
conversation / Unresolve conversation, "queue for the agent" checkbox per thread) and Files changed (+/− counts,
`parsePatch` diff per file, "+" on a line opens a line comment). Merge box: checks list with "Fix failing checks"
(writes the checks brief, sends "Investigate and fix the failing checks on pull request #n without committing or
pushing. The details are in "<path>"." to the chosen session — chat send or PTY prompt), merge method select, Merge
(confirm), block reason text. Composer: comment, and Review (Approve / Request changes / Comment; "You can’t review
your own pull request"). Bottom bar "N review conversations queued for the agent" Clear / Send. Markdown via marked +
DOMPurify (as ChatView). Links open in the browser.

- [ ] typecheck/test/build; commit `feat(ide): pull request tab with reviews, checks and merge`.

### Task 11: Terminal panel and script palette

**Files:** Create `components/ide/{TerminalPanel,RunScriptPalette}.tsx`; modify `TerminalView.tsx` (take an id that is
a session or terminal), `IdeShell.tsx` (bottom panel toggle `⌃\``, "Run Script…" button in the title bar, status bar
"Terminals"), `Workspace.tsx` (panel `terminal`), `styles/ide.css`.

**Behaviour:** bottom panel with a rail of the focused project's terminals ("New terminal", double-click rename,
"Delete terminal", "No terminals."), the selected terminal's xterm on the right; ⌘-click opens it as a workspace tab.
Exited script terminals show "Click to re-run in the same terminal". Run Script palette (⌘⇧R): "Search scripts…",
scripts of the focused project with the package-manager badge, Install / Clean rows, Java runtime line, "No scripts
defined." / "Open a project to run scripts"; Enter creates a terminal named after the script and shows it.

- [ ] typecheck/test/build; commit `feat(ide): terminal panel and run-script palette`.

### Task 12: Verification and docs

- [ ] Full: `pnpm typecheck`, daemon / desktop-ui / memory-engine tests, `pnpm build` (record counts).
- [ ] Live smoke outside the repo: a temp repo + bare origin through `IdeService` git requests (commit, push, branch,
  stash, worktree create/remove with scripts); `gh` lookup on a real repo if `gh auth status` passes.
- [ ] `docs/TESTING-yuri-ide.md` Phase 3 walk and "Known limits after Phase 3"; build log Phase 3 rows; `CLAUDE.md` map
  rows + messages. Name gate; commit `docs(ide): phase 3 testing walk, map and build log`.
