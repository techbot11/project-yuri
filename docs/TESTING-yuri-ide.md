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

## Known limits in Phase 1

- One session in the centre at a time (tabbed panes come with the editor in Phase 2).
- No file tree, editor, git, PRs, team mode or LSP yet (Phases 2–4).
- Voice approval of `ide-` cards comes in Phase 5; answer by click.
