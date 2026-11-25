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
