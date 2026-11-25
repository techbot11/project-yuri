# Yuri IDE — build log

Who built each task, how it went, and what was kept. Implementer: the opencode CLI (`opencode run --auto`),
reviewed by Claude before every commit; Claude takes a task over when a model does not deliver.

## Model record

| Model | Tasks given | Accepted as delivered | Needed fix rounds | Taken over | Notes |
|---|---|---|---|---|---|
| console-nvidia/minimaxai/minimax-m3.1-flash | | | | | first choice |

Fallback order: `console-nvidia/nvidia/nemotron-3-ultra-550b-a55b` → an opencode free model
(`numes/deepseek/deepseek-v4.1-flash:free`, `opencode/*-free`) → `google/antigravity-claude-sonnet-4-6`.

## Phase 1 tasks

| Task | Model | Rounds | Outcome | Commit | Notes |
|---|---|---|---|---|---|
| 1 Native deps, host bundle, packaging | minimax-m3.1-flash → Claude | 2 runs | done (taken over by Claude) | see git log | minimax added deps/allowBuilds/test; Claude: package-aware `shouldDrop`, `stageRuntimePackage` (chmods `spawn-helper`), host bundle in both builds. node-pty 1.1.0 is N-API: verified spawning under Electron 35.7.5 (ABI 133), no Electron rebuild needed. Its `spawn-helper` installs without +x. |
