# Testing Yuri IDE

Manual walk for what unit tests can't prove. Spec `docs/superpowers/specs/2026-11-24-yuri-ide-design.md`,
plan `docs/superpowers/plans/2026-11-24-yuri-ide-phase-1.md`.

## Before you start

- Build the daemon once so the session host bundle exists: `pnpm --filter @yuri/daemon build`
  (`dist/yuri-ide-host.cjs`). In dev the daemon starts the host from that bundle; a rebuild replaces the host.
- For opencode sessions, run your own opencode background service: `opencode serve --service`.
- `pnpm dev`, then open the main window.

## 1. Mode switch and Yuri in the corner

1. Click the `</>` button in the Rail. The whole window becomes Yuri IDE (title bar, sidebar, centre, right panel, status bar).
2. Yuri's avatar sits bottom-right, small. It is calm while idle; connect voice and speak: it animates while she listens/speaks.
3. Click the avatar: Connect/Disconnect, Mute and a text box. Type to her; she answers. `Esc` closes the panel.
4. Press ⌘⇧Y: back to Yuri. Press it again: back to the IDE. Voice never drops while switching.
5. Quit and reopen the app: it reopens in the last mode.

## 2. Projects and sessions

1. Sidebar `+`: pick a project folder. It appears with a colour dot.
2. Project `+`: New session → Claude Code, Chat. The session row appears and opens in the centre.
3. Send a message. The reply streams in place; tool calls show as rows (click to expand).
4. Ask it to run a shell command. An approval card appears inline AND as Yuri's card on the dashboard/notch.
   Answer it from the notch: the IDE card disappears too, and the agent got exactly one answer.
5. While it is working, type another message: it goes into the queue (chip). "Send now" sends it at once.
6. Switch the session to Terminal: the Claude TUI opens on the same conversation (`--resume`). Switch back to Chat.
7. New session → opencode (with the service running): chat works; a permission shows one card only (not a second
   `aw-` card from the notch watcher). Stop the service: opencode is greyed out in New session with how to start it.
8. New session → Terminal: a plain login shell. Run `yes | head -200000`: the UI stays responsive, voice unaffected.

## 3. Sessions survive a daemon restart (review focus 1)

1. With a Claude chat mid-turn and a terminal running, touch any daemon source file (dev `tsx watch` restarts the daemon).
2. Both sessions keep running. The terminal redraws its scrollback; a pending approval is still answerable.
3. Quit the app: the session host stops too (`~/.yuri/ide/host.json` pid is gone).

## 4. Notch and awareness

1. With agent watch on, IDE Claude/opencode sessions show in the notch as "Yuri IDE" rows; a pending approval marks them.
2. Ask Yuri "what happened in my sessions?": the IDE session's start / needs-you / done are in her awareness.

## 5. Import

1. Sidebar `⇣`: pick the reference app's `state.json`. Projects, groups and sessions appear; missing folders and
   duplicates are listed; Codex sessions are kept archived.

## 6. Packaged app (CLAUDE.md §5)

1. `pnpm package`; copy `Yuri.app/Contents/Resources/daemon` to `/tmp` and run the daemon from there.
2. Run the app from `/Applications`: open the IDE, start a terminal session and a Claude chat.
3. `Resources/daemon/yuri-ide-events/` exists; `node_modules/node-pty/prebuilds/<platform>-<arch>/spawn-helper` is executable.

## 7. The editor (Phase 2)

Prerequisites: a project that is a git repo with some TypeScript, plus `rg`, `npm`, and (for Go/Java) `go` / a JDK on PATH.

1. **Panes.** Open two sessions and a file: each is a tab; drag a tab to split right/below, close one, quit and relaunch
   — the layout comes back. Closing a file tab with unsaved edits asks "Discard unsaved changes?".
2. **Files view** (sidebar → Files). Folders load as you expand them; gitignored entries are dimmed; modified files are
   coloured and folders containing changes carry a dot. With two projects, the picker switches between them.
3. **File actions** (right-click a row): New file / New folder (inline name), Rename (F2), Duplicate (`a 2.ts`), Copy +
   Paste, Cut + Paste (moves), Copy path, Reveal in Finder, Delete → "Move … to the Trash?" → the file is in the macOS
   Trash. Paste a folder into itself → "Can't paste a folder into itself." Drag a row onto a folder: it moves.
4. **Import.** Drag files from Finder onto a folder (or the tree), and use the header "Import files…": copies land in the
   project (`name 2.ext` when taken).
5. **Editor.** Open a `.ts` file: Yuri's theme, ⌘S saves (tab dot clears). Edit the same file in a terminal, then save in
   the editor → "Changed on disk" with Reload / Overwrite. A `.md` file has Preview. A binary or a >2 MB file says so.
6. **Search** (⌘⇧F): results grouped per file with the match highlighted; Match case / whole word; include
   `*.ts` / exclude `**/*.test.ts`; clicking a hit opens the file at that line. Fewer than 2 characters searches nothing.
7. **Quick open** (⌘P): fuzzy file names; `@name` lists symbols (functions, classes, types…); Enter opens at the line.
8. **LSP.** First TS file in a project without `typescript-language-server` on PATH: it installs into
   `~/.yuri/ide/lsp/typescript` (pinned 5.1.3 + typescript 5.9.3). Then: a type error is underlined, hover shows types,
   ⌘-click / F12 jumps (a definition in another file opens its tab), Shift+F12 lists references, completions appear.
   Repeat for a `.go` file (gopls v0.20.0 via `go install` when missing) and a `.java` file (jdtls 1.50.0 download,
   checksum-verified). With no toolchain, nothing breaks; the server just stays unavailable.
9. **Changes panel** (right). Edit, add and delete files: they list under Changes with M / U / D; Stage moves one to
   Staged; Unstage moves it back; Discard (confirm) restores it. Click a file: its diff opens in a tab; ↑/↓ walk the
   changes; "Revert this change" undoes one hunk (an open, unedited editor tab follows); Stage / Revert file work there too.
10. **Shared folder.** Start two sessions in the same project: the Changes panel warns "2 live sessions share this
    folder". Start a third: the dialog warns and offers **New worktree** (name suggested); it starts in
    `<project>/.worktree/<name>` on branch `<name>`, listed under the project in the sidebar, and the repo's own status
    stays clean (`/.worktree/` in `info/exclude`).
11. **Terminal extras.** ⌘F in a terminal opens Find (Enter / Shift+Enter); URLs are clickable and open in the browser.
12. Monaco loads only in IDE mode: Yuri's normal window does not fetch the `Workspace-*.js` chunk.

## 8. Git, worktrees, pull requests, terminals (Phase 3)

Prerequisites: a project that is a git repo with an `origin` you can push to, `gh` installed and signed in (`gh auth status`),
Claude Code installed (for the AI commit message). Nothing below runs git or gh unless you click it (status is read every 4 s).

1. **Git panel** (right). Branch button shows the branch with ↑/↓. Stage / unstage / discard files and "Discard staged"
   (confirms, says how many new files are deleted). "Working tree is clean." when there is nothing.
2. **Commit.** Stage a file; ✦ writes a one-line message (Claude Code, haiku, no tools — check `~/.claude/projects/…` gets no new
   transcript for it); without anything staged ✦ is disabled with "Stage changes to generate a commit message". Commit; the
   draft survives switching tabs. With nothing staged and the branch ahead/behind the button reads "Sync Changes n↑ m↓"; on an
   unpublished branch "Publish Branch".
3. **Remotes.** ⋯ → Fetch / Pull / Push: a notice says "<Op> succeeded|failed" with git's output. Pull on a branch with no
   upstream but an `origin/<branch>` sets it ("Tracking origin/<branch>"); without one it says to push first.
4. **Branches.** Branch button → "Search or create branch…": Local / Remote lists, "current". Picking a remote branch makes a
   local branch that TRACKS it (`git rev-parse --abbrev-ref @{upstream}`). A new name + Enter asks "Create branch …?". Try `-D`
   or `a b`: refused, nothing changes.
5. **Stash.** ⋯ → Stash changes (optional message, untracked files included); ⋯ → Stashes → an entry → Apply / Pop / Drop
   (Drop confirms).
6. **Graph.** Expand Graph: lanes and merges draw in Yuri's colours, HEAD's node is hollow, refs badge (branch/remote/tag);
   "Load more" after 100. Click a commit → its files (renames show `old →`); click a file → a read-only diff tab `<file> @ <short>`;
   right-click → Copy Commit Hash / Copy Commit Message.
7. **Worktrees.** Project ⋯ → New Worktree…: suggests `wt-N`, folder `.worktree/wt-N`; New branch (from the current branch) or
   Existing branch. Put `.env` in `.gitignore` and `.worktreeinclude`: it is copied, a tracked file listed there is not.
   Project ⋯ → Setup and cleanup…: set setup `echo $YURI_IDE_WORKTREE_BRANCH; pnpm install` — a new worktree opens a "Worktree
   setup" terminal running it. Set cleanup `exit 1`, then worktree ⋯ → Delete worktree…: "The cleanup script failed, so the
   worktree was kept." Clear it; with an uncommitted file the delete asks again ("Discard them and delete") before `--force`.
   `git worktree add` in a shell, then project ⋯ → Sync worktrees (or restart): the worktree appears; remove it in the shell and
   sync: it goes.
8. **Pull requests.** On a branch with a PR the Git panel shows `#n title` with a checks dot → opens the PR tab: Conversation
   (description, comments, reviews, review conversations with Reply… / Resolve / Unresolve and "For agent"), Files changed
   (unified diff per file, threads in place, hover a line → + → "Leave a comment on this line…"), the merge box (decision, checks
   with Details, method, Merge — confirms "Merge #n into base?"; a block reason instead when it can't), and Comment / Approve /
   Request changes (your own PR: "You can’t review your own pull request"). A comment that starts with `--` posts as text.
9. **Hand-offs.** Tick "For agent" on threads → bottom bar "N review conversations queued for the agent" → Send to agent: the
   brief lands in `<repo>/.git/yuri-ide/briefs/pr-<n>-review.md` and the session chosen top-right (the one that opened the PR,
   else the latest; or a new Claude Code session) gets one prompt pointing at it — chat or terminal view. "Fix with agent" does the
   same with the failing checks' log excerpts.
10. **Terminals.** Status bar "Terminals" (or ⌃\`) opens the bottom panel: + makes a login shell in the focused project;
    double-click renames; × deletes; ⌘-click opens one as a tab. Restart the daemon (touch a daemon file in dev): the shell keeps
    running and redraws. Title bar "Run Script…": the project's scripts (pnpm/yarn/bun/npm by lockfile or the project's override;
    Go launch configs + Makefile + go tasks; Maven/Gradle with wrapper and the JDK the project asks for, "not installed" when
    missing) plus Install / Clean; Enter runs it in a new terminal; when it exits, "Run again" re-runs it in place.

## 9. Team mode and agent control (Phase 4)

Prerequisites: Claude Code installed and signed in (team members are Claude Code terminal sessions). A project that is a git repo
(a throwaway one is best: members edit files). For the opencode part, your own opencode service running (`opencode serve --service`).

1. **Agent control in a session.** Start a Claude Code session (either view) and ask it to "list the sessions in this project".
   It uses `mcp__yuri-ide__list_sessions` without asking. Ask it to "start a sub-session that reads the README": it calls
   `spawn_session`; the new session appears nested under it in the sidebar. Ask it to open a terminal running `ls`: Claude asks
   permission first (create_terminal is never auto-allowed), then a terminal appears and `read_terminal_output` reads it.
   `ps -Eww | grep YURI_IDE_CONTROL_TOKEN` shows the token only in environments, never in a command line.
2. **Scope.** Add a second, unrelated project. From a session in the first, ask it to list sessions of the second project's id: it
   is refused ("No project … in this tree"). Ask it to start a session with `--dangerously-skip-permissions`: refused (only
   `--model`/`--effort`).
3. **opencode.** Start an opencode chat session; ask it to list the sessions here: the `yuri-ide_list_sessions` tool answers. A
   session you start yourself in the same folder with `opencode` outside Yuri sees the tools too but gets "These tools only work in
   Yuri IDE sessions."
4. **New Task.** Title bar → New Task… (or a project's ⋯ → New Task…). Write a brief, keep **Gated**, untick everything but Builder
   and Reviewer, tick "Remember this selection". Start task: a task tab opens; the sidebar lists the task under the project with a
   member count and a status dot. "Change" opens the role library.
5. **Task tab.** Team graph: a dashed task card, the Lead under it, hires under whoever hired them; each card shows role, read-only
   tag, live status ("Running Bash", "Needs you", "Waiting on 1 teammate"). Coordination lists brief, hires, messages, reports with
   m:ss times; clicking a name selects that member. Agent session shows the selected member's terminal; the box under it sends
   that member a note (it is typed in once its turn ends). Drag a pane header onto another to swap them (remembered).
6. **Gate.** When a member calls `team_request_gate`, an amber bar appears: "<member> is asking to proceed", checkpoint chip,
   summary, note box, Reject / Approve. The lead's notch row shows "needs you". Reject with a note: the member gets the decision
   and the note. Restart the daemon while a gate is open (touch a daemon file in dev): the bar comes back and answering it still
   reaches the waiting member (review focus 3).
7. **Read-only roles.** A reviewer asked to "spawn a session to fix it" is refused ("Your role (reviewer) is read-only…").
8. **Pause / resume / cancel / delete.** ⋯ → Pause task interrupts every member; resume tells the lead to pick up. Cancel releases
   the members (their sessions close) and keeps the lead. Delete removes the task and its member sessions; the log stays in
   `~/.yuri/ide/tasks/<id>.jsonl` (0600).
9. **Finish.** The lead's `team_finish` is refused while only one role took part or a member owes a required skill; once accepted
   the task reads Completed and the Task details dialog shows the summary.
10. **Role library.** Edit the reviewer's prompt, switch the tester off, add a custom role "docs" that writes; New Task lists it.
    "Restore shipped" puts a built-in back. Built-ins cannot be deleted.

## 10. History, plans, usage, extensions, app chrome, voice approval (Phase 5)

Prerequisites: a project with past Claude Code conversations (any `claude` run in that folder), and for opencode parts your service.

1. **History.** More ▾ → History… (or ⌘Y): the project's past Claude Code and opencode conversations under Today / Yesterday / …,
   with titles (your `/rename` title, else Claude's, else the first message). Type in the search box: it matches any line. Resume opens a
   session on that conversation (or the IDE session that already has it: "Open"); Delete moves a Claude transcript to the Trash after a
   confirm (refused while a session has it open). A session you have not named takes Claude's title within a few seconds.
2. **Plans.** More ▾ → Plans: a tab listing `~/.claude/plans/*.md`, newest first; the selected plan is rendered.
3. **Usage.** More ▾ → Usage…: Claude Code tokens by model and a 30-day bar chart (no dollars), plan-limit gauges when Claude Code reports
   them (else "Plan limits aren't available"); opencode sessions with tokens and the cost opencode itself reports.
4. **Extensions.** More ▾ → Extensions…: Claude Code Skills (yours, this project's, and "From plugin …" groups), Plugins (Enabled switch,
   Update, Uninstall, "Check for updates"), MCP servers (Remove), Agents, Marketplaces (Add / Update / Remove, per-plugin Install);
   opencode Agents, Commands and MCP servers (read-only). Each action runs `claude …` and shows its own error if it fails; Delete on a
   plugin's skill is not offered.
5. **Shortcuts.** ⌘/ opens the sheet; Change records a new key (Esc cancels), Reset/Off; a shared key is marked. Try ⌘N, ⌘⇧T, ⌘J, ⌘W,
   ⌘] / ⌘[, ⌘1–9 / ⌘⌥1–9, ⌘⇧J / K, ⌘B / ⌘⌥B, ⌘⌥Z (zen: only the editor), ⌘= / ⌘- / ⌘0 (zoom, remembered), ⌘, (settings).
6. **Notifications and badge.** With the window in the background, a session finishing a turn notifies "Finished its turn."; one waiting on
   you (approval, question, gate) notifies "Needs you." and the Dock badge counts what waits. Nothing for the session you are looking at.
7. **Keep-awake.** While a session works, `pmset -g assertions` lists Yuri's PreventUserIdleSystemSleep-style assertion; it goes a minute
   after the last session stops (Settings switch turns it off).
8. **Auto-archive.** Settings → Archive idle sessions. A session untouched for 5 days leaves the sidebar at the next hourly sweep (never a
   pinned one, a running one or a live task's member); it shows under Archived (↺ to unarchive) and in History.
9. **Session menu.** Right-click a session: Rename (inline), Pin, Switch view, Archive, Delete….
10. **Voice approval.** Notch → Voice approvals on, your voice set as owner. When an IDE Claude chat asks for a tool, say "approve": Yuri
    answers it (once). "Always" by voice is refused; another person's voice is refused; questions and plans are never answered by voice.

## 11. Parity gaps closed (Phase 6)

1. **Home.** The sidebar's first section is ⌂ Home (your home folder). Its menu has "Colour and badge…" and no Remove / worktree
   items; ⌘P, search and symbols in Home find nothing (they would scan your whole home folder), Files still browses it.
2. **Projects and groups.** Projects header ▤ → New group: a name and one of 8 gradients, or a custom pair of colours. A group header
   shows its gradient; right-click → Rename or recolour…, Delete group… (its projects stay, ungrouped). Project menu → Edit project…:
   name, colour, two-letter badge (shown instead of the dot), group; "Add to a new group…"; Remove project… (the folder is not touched).
3. **Drag to reorder.** Drag a group header above another; a project onto another project (it lands before it, in that project's group)
   or onto a group header / section (its end, joining that group); a session onto another session of the same project. A line shows
   where it lands; Home and worktrees do not move; a drop that changes nothing sends nothing.
4. **Command palette and pickers.** ⌘⇧P lists every shortcut action plus Plans, Usage, Extensions, Team roles, Add project folder…, New
   group…, Back to Yuri, with their keys; type to filter (prefix, then substring, group, keyword, then letters in order). ⌘O: go to a
   project (name, then path); type `#` (or press ⌘⇧O) for sessions, the focused project's first.
5. **Retract.** In a Claude chat, send a message and press Esc with an empty composer while it runs: the turn stops and, if nothing
   answered yet, the message leaves the transcript and returns to the composer. Once the agent has started answering, Esc only stops.
6. **Effort and context.** A Claude chat's composer shows an effort picker when the chosen model offers efforts (the next chats remember
   the model and effort); Context opens a popover: tokens used of the window, a bar and the categories (reserved buffer, free space).
7. **Background tasks.** Ask a Claude chat to run something in the background (e.g. `sleep 60` with run_in_background): a "Background
   command" row appears with Running → Finished/Stopped; Read shows the last 16 KB of its output; Stop ends it.
8. **Sign-in prompt.** A Claude chat whose turn fails because it is not signed in shows "Sign in to Claude Code", which opens a terminal
   running `claude auth login`. An opencode turn that fails (e.g. a provider's 401) now shows opencode's message in the chat, with "Sign
   in to a provider in opencode" (`opencode auth login`) for an auth failure.
9. **Names reach the agent.** Rename a Claude session (menu → Rename): `claude --resume` in that folder lists the new name (Yuri appends
   a `custom-title` record to its transcript). Rename an opencode session: opencode's own session list shows the new title.
10. **opencode plan limits.** Usage: under opencode, gauges for the OpenCode Go allowance (rolling / weekly / monthly) and Console budgets
    when the service reports them, or the workspace name with "no OpenCode Go plan or budgets"; the Console usage link as text.
11. **Trash.** Delete a file in a project → it goes to the Trash. Main refuses anything outside the folders in
    `~/.yuri/ide/trash-roots.json` (every project and worktree, `~/.claude/skills|agents|projects`), e.g. a file reached through a
    symlinked folder pointing out of the project, and everything while that file is missing. Files in Home cannot be trashed.
12. **Trust prompt.** Start a team task in a folder Claude Code has never opened: the lead's terminal shows Claude's "Is this a project
    you trust?" and the session turns "needs you"; nothing is typed into it. Answer Yes in the lead's terminal view: the task starts.
13. **Grants and terminals.** Quit a Claude session's agent with `/exit` in its terminal view: its agent-control token stops working at
    once (the host revokes it on exit). An agent's `create_terminal` with a `cwd` that is a symlink out of the project is refused.

## Known limits (after Phase 6)

- The AI commit message always uses Claude Code (haiku), even in a project whose sessions use opencode: opencode has no one-shot
  run that stays out of the user's session list.
- A finished script terminal's output is not kept by the session host: reopening its tab after it exited shows an empty screen
  with "Run again".
- "Files changed" is a unified diff (no side-by-side); a line comment can only go on a line that is in the patch.
- Worktrees made outside Yuri are picked up at daemon start and on "Sync worktrees", not by a file watcher.
- The typed `commit_made` event (spec §5.8 events bus) is not emitted yet; the bus itself is not built.
- Retract, effort, the context view and background tasks are Claude chat only (opencode has its own model variants and no task API the
  IDE uses). Chat attachments (images) and slash-command completion in the composer are not built.
- A session is dragged within its project only (moving one to another project is the agent control tool `move_session`, Claude only).
  Drag-and-drop has unit tests for where things land; the drag itself is checked by hand.
- Usage shows no dollars for Claude Code (its transcripts carry none and Yuri does not price models); IDE work is not booked in Yuri's spend
  ledger (that ledger gates Yuri's own work against her daily budget).
- Claude plan limits use the Agent SDK's experimental usage call; when it changes or is unavailable the view says so. opencode limits use
  its experimental `usage.limits`, asked for the folder of an IDE opencode session (else the first project).
- opencode extensions are read-only (opencode has no install CLI); its MCP list is read from `opencode.json(c)`, not the running service.
- History search scans transcripts on each query (fast enough for hundreds of sessions, not indexed). Home's history is the home folder's
  own Claude conversations only (not every folder under it).
- `ide-trash`: the allow-list is every registered project that is at least three folders deep and not the home folder or above it (main
  re-checks this), a worktree only inside its parent's folder, never `~/.yuri`. Adding a folder as a project still makes its contents
  trashable, and the renderer can already open a shell, so this is defence in depth, not a hard boundary. Home is never on the list.
- The IDE's file API never writes inside `~/.yuri`, and in Home never writes a top-level dot entry (`.ssh`, `.claude`, `.config`, shell
  rc files): "Yuri IDE doesn't change that file". Reads are not restricted.
- A team member started in a folder Claude has not trusted waits on Claude's trust prompt: the team's first message is held (and the
  session shows "needs you") until you answer it in that member's terminal view. Yuri never answers it for you.
- Home is a project whose tree is the whole home folder: agent control in a Home session (terminals, worktrees, sessions) is scoped to the
  home folder, as in the reference. Every call still needs that session's token.
- Team members are Claude Code terminal sessions only (as in the reference); opencode sessions get the control tools but not the team
  tools. opencode's client MCP is per folder, so the user's OWN opencode sessions in a folder that has an IDE opencode session also
  list the `yuri-ide_*` tools (every call from them is refused).
- The control bearer lives in the session's environment, so any process of the same user can read it (`ps -E`) and act as that
  session within its project tree. Same trust boundary as the user's own agents; the socket itself is 0600.
- A grant is revoked when Yuri stops a session and when its agent's process exits (a terminal session); a chat session's grant lasts
  until it is closed.
- The harness brief lists the repo's and the user's own skills, not plugin skills.
- The task tab's panes swap by drag but do not resize; the reference's resizable row/column is not built.
- `move_session` carries Claude Code conversations only (it copies the transcript to the new folder's slug); opencode sessions
  cannot be moved.
- The manual walks above (§1–§11) have not been run in the app; Phase 6's live checks are in the build log.
