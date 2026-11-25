# Testing Yuri IDE (Phase 1)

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

## Known limits after Phase 2

- Git beyond the Changes panel (commit, branches, log/graph, stash, push/pull), worktree list/remove/setup scripts,
  PRs, plain terminals and project scripts come in Phase 3; team mode and the agent control server in Phase 4.
- Removing a worktree project from the sidebar does not remove the git worktree yet (Phase 3).
- Voice approval of `ide-` cards comes in Phase 5; answer by click.
