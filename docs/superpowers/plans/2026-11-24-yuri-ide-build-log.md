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
