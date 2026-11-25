# Yuri IDE — build log

Who built each task, how it went, and what was kept. Implementer: the opencode CLI (`opencode run --auto`),
reviewed by Claude before every commit; Claude takes a task over when a model does not deliver.

## Model record

| Model | Tasks given | Accepted as delivered | Needed fix rounds | Taken over | Notes |
|---|---|---|---|---|---|
| console-nvidia/minimaxai/minimax-m3.1-flash | 1 | 0 | 0 | 1 | Task 1: ~40 min over two runs for deps + one test (wrong path form); too slow for the 7pm target |
| console-nvidia/nvidia/nemotron-3-ultra-550b-a55b | 1 | 0 | 0 | 1 | Task 2: no file written after ~12 min; stopped |
| google/antigravity-claude-sonnet-4-6 | 1 | 0 | 0 | 1 | Task 12: no file written after ~11 min; stopped. Three models in a row wrote little or nothing in 10+ min: likely the opencode run setup (huge brief/plan + CLAUDE.md context, or a stall), not only the models. |

Fallback order: `console-nvidia/nvidia/nemotron-3-ultra-550b-a55b` → an opencode free model
(`numes/deepseek/deepseek-v4.1-flash:free`, `opencode/*-free`) → `google/antigravity-claude-sonnet-4-6`.

## Phase 1 tasks

| Task | Model | Rounds | Outcome | Commit | Notes |
|---|---|---|---|---|---|
| 1 Native deps, host bundle, packaging | minimax-m3.1-flash → Claude | 2 runs | done (taken over by Claude) | see git log | minimax added deps/allowBuilds/test; Claude: package-aware `shouldDrop`, `stageRuntimePackage` (chmods `spawn-helper`), host bundle in both builds. node-pty 1.1.0 is N-API: verified spawning under Electron 35.7.5 (ABI 133), no Electron rebuild needed. Its `spawn-helper` installs without +x. |
| 2 IDE types and SQLite store | nemotron-3-ultra → Claude | 1 run | done (taken over by Claude) | see git log | opencode wrote nothing in ~12 min. 8 store tests. |
| 3 Host protocol, child env, paths | Claude | — | done | see git log | 6 tests. |
| 4–7 Session host: PTYs, adapters, hook events, Claude chat | Claude | — | done | one commit | Committed together: they share `host/main.ts` and the protocol. Verified a real PTY through the built host. 33 tests. Agent SDK kept external and staged. Bridge is `.cjs` (daemon package is ESM). |
| 8 opencode sessions on the user's service | Claude | — | done | see git log | 6 adapter tests + an OpencodeWatch skip test. |
| 9 Approvals broker (`ide-`) | Claude | — | done | see git log | 6 tests; no grouping change needed. |
| 10 Host runtime, client, service, WS contract | Claude | — | done | see git log | 7 tests + a live smoke (real host, plain terminal, output streamed). Fixed: `__dirname` undefined under tsx (dev). |
| 13 Renderer IDE store + socket | Claude | — | done | see git log | 7 tests; renderer mirrors IDE types. |
| 12 Mode switch, IDE frame, corner avatar | antigravity-sonnet → Claude | 1 run | done (taken over by Claude) | see git log | 2 tests; 789 renderer tests pass. |
| 14 Sidebar, projects, new-session dialog, Electron pickers | Claude | — | done | see git log | 4 tests. Trash IPC deferred to the Phase 2 file tree. |
| 15–16 Chat view, terminal view, session pane | Claude | — | done | one commit | 5 tests. Markdown: raw HTML escaped by marked, then DOMPurify. Tabbed panes (dockview) and xterm search/links addons deferred to Phase 2. |
| 17 Import projects from a file | Claude | — | done | see git log | 5 tests, synthetic fixture. |
| 11 IDE sessions in the notch + awareness | Claude | — | done | see git log | 3 tests; notch suite green. |
| 18 Verification, quit hook, docs | Claude | — | done | see git log | Full workspace: typecheck 23/23, tests 27+209+412+3054+798 pass (25 opt-in live skipped), build 13/13, name gate clean. NOT done: the manual app walk (docs/TESTING-yuri-ide.md) and the packaged-app walk. |

## Summary (2026-11-25, ~11:50)

Phase 1 is code-complete and green on every automated check. opencode delegation did not deliver: three free/cheap
models each wrote little or nothing in 10+ minutes, so Claude implemented Tasks 1–18 directly. Before trying opencode
again, test one tiny task end to end (a 10-line change) to separate a model problem from a run-setup problem.

## Phase 2 tasks (the editor)

Implementer: Claude directly (opencode was not used after Phase 1's stalls). Plan:
`docs/superpowers/plans/2026-11-25-yuri-ide-phase-2.md`.

| Task | Rounds | Outcome | Commit | Notes |
|---|---|---|---|---|
| 1 Explorer + gitignore | 1 fix | done | a0d31b1 | 8 tests. Writes also checked through symlinks (realpath of the target or its nearest existing folder); saves carry `expectMtimeMs` → `stale`. Duplicate-in-place fixed vs the reference (it refused copying a file onto its own name before uniquing). |
| 2 Search + symbols | — | done | dd8ad41 | 10 tests; rg and the JS scan both exercised. rg paths' leading `./` stripped. |
| 3 Git + worktree | 1 fix | done | 5405c3d | 8 tests. Fixed a reference bug: `discard` of tracked + untracked paths in one `checkout` aborted the whole list; now split via `ls-files`. |
| 4 Language servers | — | done | 0dd66a9 | 6 tests against a fake stdio server. All three servers pinned (gopls v0.20.0, ts-ls 5.1.3 + typescript 5.9.3 with `--ignore-scripts`, jdtls 1.50.0 sha256-checked) where the reference floated `latest`. Failed starts retry after 60 s. |
| 5 Editor contract, wiring, Trash IPC | — | done | 64a8362 | 4 contract tests + 1 service worktree test + 2 trash-guard tests. |
| 6 Monaco, LSP client, workspace store | — | done | c4b2263 | 14 tests. Monaco 0.55.1 (the reference's); TS/JS built-in features off so the LSP is the one source. |
| 7 Panes, editor, diff | — | done | 615d638 | 4 revert-hunk tests. Renderer build needed `--max-old-space-size=8192` (Monaco OOMed the default heap): set in the `build` script. Workspace is a lazy chunk, so Yuri's own window does not load Monaco (Dashboard chunk 9.5 MB → 1 MB). |
| 8 Files view, search, quick open | 1 fix | done | 90e156e | 6 tests (fuzzy ranking needed a basename-substring path). |
| 9 Changes panel, worktree offer | — | done | 227f6ce | 5 tests; worktree projects now listed under their parent in the sidebar. |
| 10 Verification + docs | — | see below | (this commit) | |

## Phase 2 summary (2026-11-25)

Code-complete and green: workspace typecheck 23/23, tests daemon 3091 (25 opt-in live skipped) + desktop-ui 822 +
memory-engine 209, build 13/13, name gate clean. Live smoke outside the repo: `IdeLsp` installed the pinned
typescript-language-server into a scratch dir, published "Type 'string' is not assignable to type 'number'." and
answered hover in ~4 s. NOT done: the manual app walk (`docs/TESTING-yuri-ide.md` §7: tree actions, Trash, Finder
drop, dockview tabs, Go/Java servers) and a packaged-app check; Go (gopls install) and Java (jdtls download) were not
run live.

## Phase 3 tasks (git, worktrees, pull requests, terminals)

Implementer: Claude directly. Plan: `docs/superpowers/plans/2026-11-25-yuri-ide-phase-3.md`.

| Task | Rounds | Outcome | Commit | Notes |
|---|---|---|---|---|
| Plan | — | done | 9a31e51 | |
| 1 Git core | 1 fix | done | 579a97f | 16 git tests on real repos + a bare origin. Checkout of a remote branch now TRACKS it (`checkout --track`); the reference made a new branch off HEAD. git suites got 30 s timeouts: the machine was loaded (load avg ~8) and repo setup alone took ~1 s. |
| 2 AI commit message | — | done | 7bf380d | 8 tests, fake spawn. Same flags Yuri's brain roll-ups already use (`--tools '' --strict-mcp-config --max-turns 1`). |
| 3 Worktrees | 1 fix | done | 8182859 | 9 worktree + 3 service + 1 store test. `wt-N` suggestions, existing-branch worktrees, cleanup-first removal (`dirty` → force), sync at boot. |
| 4 Pull requests | — | done | 187a8f6 | 11 tests with a fake gh. User text passed as `--body=…` / `-f key=…`. |
| 5 Terminals + scripts | — | done | 5a7fa7f | Store table `ide_terminals` (ids `t_…`), PTYs in the session host; scripts for node/Go/Java ported into one file (`ide/scripts.ts`, plan said five). package.json script names are shell-quoted (the reference passed them raw). |
| 6 Contract + wiring | — | done | a8d8628 | 5 contract tests; full daemon suite 3144 passed / 25 skipped. |
| 7 Renderer helpers | 1 fix | done | df71d49 | Graph lanes, briefs, patch parser, hand-off target, panel ids: 52 IDE lib tests. |
| 8 Git panel | — | done | cb53f22 | Plan's seven `git/*` components folded into `GitPanel.tsx` + `GitGraph.tsx`; ChangesPanel became its sections. Stash message via an in-app dialog (Electron has no `window.prompt`). |
| 9 Worktree UI | — | done | 2d71ad1 | Project ⋯ menu; setup script runs in a "Worktree setup" terminal tab; `ide_worktree_create` retired for `ide_worktrees_create`. |
| 10 PR tab | — | done | 8ed269d | `ide_pty_submit` added so hand-offs reach terminal-view agents around the user's draft. Markdown link clicks open the browser. |
| 11 Terminal panel + scripts palette | — | done | 0a4a3a8 | ⌃\` toggles; "Run Script…" in the title bar. |
| 12 Review fixes + docs | — | see below | (this commit) | |

**Independent review (security reviewer subagent, daemon diff) and fixes:** (1) pathspec magic (`*`, `:(top)*`) in stage /
unstage / discard could reach outside a project that is a subfolder of a repo → those commands run with `--literal-pathspecs`
(not globally: `check-ignore` and `stash` refuse it); (2) the commit-message `claude -p` ran in the repo, loading its `.claude/`
hooks → now in an empty temp folder with `--setting-sources user`; (3) Go launch.json string `args`/`buildFlags` reached the
shell raw → split and quoted; (4) CI-log fetch trusted any host/path in a check URL → only https, the PR's own host, no dot
segments; (5) a project registered through a symlink failed "did not show up" after creating a worktree → matched by real path;
(6) merge now pinned with `--match-head-commit`; (7) setup scripts written per worktree, not one shared file; (9) the working-tree
side of a diff no longer follows a symlink out of the project. (8, arbitrary terminal commands over the token-gated socket, is by
design.)

**Live checks:** `gh` signed in: `lookupPullRequest` on this repo answered `{available: true, pr: null}` (no PR for this branch);
`getPullRequestDetail(#32)` read state `merged`, 29 files, merge methods squash/merge/rebase via GraphQL, and resolved the local
diff range. git, worktree and script paths are exercised on real temp repos by the unit tests.

## Phase 3 summary (2026-11-25)

Code-complete. Workspace typecheck 23/23 and build 13/13 (before the review fixes; daemon rebuilt after them), desktop-ui 834
tests, IDE daemon folder 155, full daemon suite 3142 passed / 25 skipped with 3 timeouts and memory-engine 210 + 1 timing
failure, all at load average ~30 in files Phase 3 did not touch — each passed when re-run alone (73 + 8). Name gate clean.
NOT done: the manual app walk (`docs/TESTING-yuri-ide.md` §8) and a packaged-app check.

## Phase 4 tasks (team mode and agent control)

Implementer: Claude directly. Plan: `docs/superpowers/plans/2026-11-25-yuri-ide-phase-4.md`.

| Task | Rounds | Outcome | Commit | Notes |
|---|---|---|---|---|
| Plan | — | done | 62646f4 | Socket in the session host, tools + team engine in the daemon (the host has no store); the spec put the orchestrator in the host. |
| 1 Store | 1 fix | done | 81d9d63 | `ide_tasks`, `ide_task_members`, `ide_task_gates`; `ide_sessions.parent_session_id`, `created_by`; roles in IDE settings. |
| 2 Team core | — | done | 1e57342 | Roles, prompts, harness brief, task log: 11 tests. Harness lists repo + user skills (plugin skills wait for Phase 5). |
| 3 Host control socket | 1 fix | done | dd98a2e | Grants, forwarding, gate replay, `pty.deliver`, hook events. Delivery never types into a permission/elicitation menu (the reference did). `deliver` name clashed with the PTY manager's private method → `deliverMessage`. |
| 4 Proxy + injection | 1 fix | done | 70060f2 | `control.cjs`, `--mcp-config` with `${…}` placeholders, `--allowedTools` minus `create_terminal`/`write_terminal`, role flags (variadic lists as one comma value). |
| 5 Control tools | — | done | 5dbb4cd | 15 tests. `spawn_session` extra args limited to `--model`/`--effort` (the reference passed any flag); `close_session` refuses a parent that contains the caller and team members. |
| 6 Orchestrator + team tools | 1 fix | done | 78e74f2 | 16 tests; an open gate for the same member + checkpoint is reused, so a replayed call re-attaches. |
| 7 opencode bridge | — | done | 9508670 | `connectClientMcp` per folder with IDE opencode sessions; caller from opencode's `sessionID`. |
| 8 Contract + wiring | — | done | 348da43 | `team-contract.ts`; notch "needs you" for gates. |
| 9 Renderer helpers | 1 fix | done | a962420 | Task messages live in `stores/ide.ts` (no separate store, as the plan said); sidebar nests agent-started sessions and hides team members. |
| 10 Team UI | — | done | f7df9b4 | One `TaskPanel.tsx` (gate bar, graph, timeline, member terminal) and `NewTaskDialog.tsx` (New Task + role library) instead of seven files; panes swap by drag, no resizers. |
| 11 Review fixes + docs | — | see below | (this commit) | |

**Independent review (security reviewer subagent, daemon + host diff) and fixes:** (1) chat sessions put the real bearer in argv: the
Agent SDK serialises `mcpServers` into `--mcp-config` → both views now use `${YURI_IDE_*}` placeholders, the token only in the child
env (confirmed in the SDK bundle); (2) read-only roles could reach past their limits through `spawn_session`/`send_prompt`/terminals →
refused and hidden for read-only members; (3) a gate call replayed after a restart could revive a cancelled task or un-pause one →
refused on paused/ended tasks; (4) `--model -x` passed the extra-args check → values must start with a letter or digit; (5) no cap on
calls in flight → 32 per connection, 10 min per non-gate call. Not changed, listed as known limits: (6) a grant outlives a session that
died on its own; (7) `create_terminal`'s cwd check is lexical.

**Live checks:** the built host + proxy on temp sockets with a fake daemon: a granted token lists and calls tools (caller = its
session), a wrong token gets an empty list and a refusal, the socket is 0600. Real Claude Code (haiku, `-p`, `--strict-mcp-config`)
with our `--mcp-config` expanded the `${YURI_IDE_*}` placeholders from its env, spawned the proxy, listed and called `list_sessions`
through the host (answer `smoke-ok`); the token was not in its argv.

## Phase 4 summary (2026-11-25)

Code-complete. Workspace typecheck 23/23 and build 13/13; full daemon suite 3226 passed / 25 skipped (IDE folder 236), desktop-ui
842, memory-engine 217 — all after the review fixes. Name gate clean. NOT done: the manual app walk (`docs/TESTING-yuri-ide.md` §9),
a packaged-app check, a live opencode client-MCP run, and a live multi-member team run (cost: several Claude sessions).

## Phase 5 tasks (the rest of parity)

Implementer: Claude directly. Plan: `docs/superpowers/plans/2026-11-25-yuri-ide-phase-5.md`.

| Task | Rounds | Outcome | Commit | Notes |
|---|---|---|---|---|
| Plan | — | done | d5189d8 | Spend ledger deliberately NOT reused (it gates Yuri's own budget); no model prices (the reference's table not ported). |
| 1 History + titles | — | done | f8785f9 | Claude transcripts per project (subfolder slugs, cwd check), opencode via the service, resume re-opens the IDE session that has it, title sync. |
| 2 Plans + usage | — | done | 6bcd655 | Tokens only for Claude; limits via the SDK's experimental usage call in the host (live: answered in 1.3–2.2 s, `team` plan, no model call). |
| 3 Extensions + marketplaces | — | done | 9cd1625 | `claude plugin …` argv on click; `claude plugin marketplace list --json` shape checked live (2.1.331). opencode read-only (jsonc). |
| 4 Views | — | done | b41d85f | History, Plans tab, Usage, Extensions; title-bar "More ▾". |
| 5 App chrome | 1 fix | done | fc93c47 | 26 shortcuts + sheet with rebinding, zen/sidebars, zoom, notifications, badge, keep-awake (powerSaveBlocker, 60 s grace), auto-archive, settings. `workspaceTabs` moved to the workspace store so Monaco stays in the lazy chunk. |
| 6 Voice approval | — | done | df6637b | `answer_approval` takes the newest `ide-` TOOL card too; owner-only, once/reject only. |
| 7 Parity pass | — | done | 0ab5829 | Session context menu (rename inline, pin, switch view, archive, delete) and an Archived list. |
| 7 Review fixes + docs | — | see below | (this commit) | |

**Independent review (security reviewer subagent, daemon + main diff) and fixes:** (1) auto-archive took a parent's sub-sessions even when
pinned, running or on a live task → children use the same rule (opencode chats count as running); (2) a transcript id from a sibling slug
folder (`app-2`) could be resumed or trashed → outside the project's own slug folder the transcript's recorded cwd must be inside the
project; (4) the limits session loaded the user's settings, hooks and MCP servers → `settingSources: []`, `strictMcpConfig`, empty
`mcpServers`, `ECC_GATEGUARD=off`, a hard 30 s race; usage cached 60 s and single-flight; (5) title sync re-parsed whole transcripts every
5 s → last 512 KB only, at most once a minute per session; plans read with a byte cap; (6) trash targets must be a real skill folder
(`SKILL.md`) or an agent `.md`; (7) at most 10 IDE notifications a minute. Not changed, listed as a known limit: (3) main's `ide-trash`
allow-list.

## Phase 5 summary and final state (2026-11-25)

Yuri IDE is code-complete for the spec's parity checklist except the gaps listed in `docs/TESTING-yuri-ide.md` "Known limits (after
Phase 5)" (drag reordering, project groups/badges/home editing, chat retract, command palette and pickers, pushing titles back to Claude,
opencode plan limits). Final checks (after the review fixes): workspace typecheck 23/23, build 13/13, daemon 3252 passed / 25 skipped (IDE folder 261), desktop-ui 854, memory-engine 217; name gate clean. NOT done across all phases: the manual app walks (§1–§10), a
packaged-app check, live runs of opencode in the IDE and of a full multi-member team.

## Phase 6 — parity gaps (2026-11-25)

Implementer: Claude directly. Plan: `docs/superpowers/plans/2026-11-25-yuri-ide-phase-6.md`.

| Task | Rounds | Outcome | Commit | Notes |
|---|---|---|---|---|
| Plan | — | done | 67295f6 | Scope: Phase 5 known limits, the two Phase 4 lower findings, §2 re-check (it found the chat's effort picker, context view, background tasks and sign-in prompt missing). |
| 1 Grants + cwd | — | done | 662e850 | Host revokes a grant on `pty_exit`; `create_terminal` cwd by realpath (`realInside`). |
| 2 Trash allow-list | — | done | 0aeb6e3 | Daemon writes `trash-roots.json` (0600, atomic, skipped when unchanged); main realpaths the parent, fails closed. |
| 3 Names back to agents | — | done | 7781933 | Claude: `custom-title` line (as its own /rename writes); opencode: `session.update {title}`. |
| 4 Retract | — | done | d90dcb9 | The reference's semantics (interrupt, take back an unanswered user item); the old host op only popped the queue. |
| 5 Effort + context | — | done | 61a2225 | `applyFlagSettings({effortLevel})`; efforts per model from `supportedModels`; model/effort remembered as chat defaults. |
| 6 Tasks + sign-in | — | done | 1f28711 | One transcript row per background task (`background_tasks_changed` / `task_notification`); read = last 16 KB of its output file. |
| 7 opencode limits | 1 fix | done | 1e7666e, e6898a3 | `experimental.usage.limits` (Go meters, Console budgets). |
| 8 Home, groups, badges | — | done | de084d2 | `ensureHomeProject`; `cleanProjectPatch` (the old update passed any mapped column, `path` included); group dialogs with 8 gradients + custom. |
| 9 Drag reorder | — | done | 0a699e3 | Pure `projectDrop` / `groupDrop` / `sessionDrop`; HTML5 drag in the sidebar. |
| 10 Palette + pickers | — | done | 6bd0e7b | ⌘⇧P / ⌘O / ⌘⇧O (or `#`), the reference's ranking. |
| 11 Live runs, review, docs | — | see below | (below) | |

**Live checks.** opencode, against the user's own `opencode serve --service` (2.x) through the IDE adapter (`scratchpad` script, a temp
folder, the test session removed afterwards): create 98 ms, `setTitle` showed in opencode's own session, a turn on `opencode/beam-free`
answered "OK" in ~4.8 s. Two bugs found and fixed (e6898a3): a turn that failed (the user's default `opencode-go` model answered 401
"Invalid credential") ended silently in the chat → `session.execution.failed` now becomes an error item with the sign-in button; and
`usage.limits` with no location answers `data: null` → asked for a folder, it returned the Console workspace (no Go plan, no budgets),
now shown as such.

Team, through the real session host (`startIde` from a scratch script, temp DB, a scratch git repo, `ANTHROPIC_MODEL=haiku`): the lead
started and exited with code 1 after ~22 s, never hiring. Its screen showed Claude's folder-trust prompt; the lead's first message was
typed into it and its Enter picked the default, "No, exit". Fixed (575ebcb): `first` delivery now waits while the trust prompt is on screen
and no hook event has arrived, and emits a needs-you status. The rerun needed the trust prompt answered; doing that from the script (as the
user) was refused by this session's permission classifier, correctly, so **the full multi-member team run was not completed** — the user
can run it by starting a task in a folder Claude already trusts, or answering the prompt in the lead's terminal (TESTING §11.12).

**Independent review (security reviewer subagent, Phase 6 diff) and fixes** — no critical or high findings: (1) the trash allow-list took
any registered project, so a renderer could register `/` → roots narrower than three folders, the home folder or above it, `~/.yuri`, and
worktrees outside their parent are dropped, and main re-checks root width; (2) Home exposed the file API over `~` → writes inside `~/.yuri`
are refused everywhere and Home refuses writes to top-level dot entries; (3) `readTask` opened the SDK's `output_file` as given → it must
resolve under `<tmp>/claude-*/…/tasks/*.output`, not through a symlink, opened `O_NOFOLLOW|O_NONBLOCK` and only as a regular file;
(4) the title record could join a cut last line → a newline is added first when the transcript does not end with one; (5) the bare `401` left
the sign-in regex (agent text could trigger the button; the opencode path uses the structured error). (6) confirmed: a chat's grant is revoked
when it closes (`stopLive`). Not changed: `ide_projects_add` takes any folder (the renderer can already open a shell), listed as a limit.

## Phase 6 summary and final state (2026-11-26)

Every gap in "Known limits (after Phase 5)" is closed, plus the chat's effort picker, context view, background tasks and sign-in prompt
(found missing on the §2 re-check) and three bugs found live (silent opencode turn errors, opencode limits needing a folder, the trust
prompt). Final checks: workspace typecheck 23/23, build 13/13, tests daemon 3273 passed / 25 opt-in live skipped, desktop-ui 870,
memory-engine 218, every other package green; name gate clean. Not done: the full live team run (above), the manual app walks, the
packaged-app check.
