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

## Known limits after Phase 3

- The AI commit message always uses Claude Code (haiku), even in a project whose sessions use opencode: opencode has no one-shot
  run that stays out of the user's session list.
- A finished script terminal's output is not kept by the session host: reopening its tab after it exited shows an empty screen
  with "Run again".
- "Files changed" is a unified diff (no side-by-side); a line comment can only go on a line that is in the patch.
- Worktrees made outside Yuri are picked up at daemon start and on "Sync worktrees", not by a file watcher.
- The typed `commit_made` event (spec §5.8 events bus) is not emitted yet; the bus itself is not built.
- Team mode and the agent control server come in Phase 4; voice approval of `ide-` cards in Phase 5.
- The manual walk above (and Phases 1–2's) has not been run in the app; only the automated checks and a live, read-only `gh` smoke (see the build log).
