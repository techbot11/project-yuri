# CLAUDE.md — working in the Yuri repo

Guidance for AI agents (and humans) making changes here. Read this before editing.
For product/architecture overview, see [README.md](./README.md).

---

## 1. The golden rules

1. **Verify before claiming done.** A change is complete only after you have run, and shown
   passing output for: `typecheck` → `test` → `build` for every affected package. For
   `desktop-ui`, `tsc --noEmit` against its solution-style `tsconfig.json` checks NOTHING —
   its `typecheck` script runs `tsconfig.web.json` and `tsconfig.node.json` directly instead. Never say
   "fixed"/"working" without evidence. Tests failing or skipped must be stated plainly.
2. **Don't commit or push unless explicitly asked.** The maintainer commits manually. No PRs,
   no `git commit`, no `git push` on your own initiative.
3. **Rebuild a workspace package after you edit it.** The daemon and apps import packages via
   their **built `dist`** (package `exports` point at `dist/index.js`). If you change
   `packages/*/src`, run that package's `build` (or `turbo build`) before the daemon will see
   the new types/code, or its typecheck will report stale errors.
4. **Match the surrounding code.** TypeScript, existing naming, existing patterns. Comments
   explain *why*, not *what*. Don't introduce new libraries or patterns when an existing one fits.
5. **Respect the free-tier reality.** This project runs on Gemini's free tier (20 req/day per
   model). Do not add new per-utterance or per-frame Gemini calls without a strong reason and a
   quota story (cooldown / fast-path / model bucket). See §6.
6. **Be honest about limits.** If something can't be fixed in code (e.g. a hard daily quota),
   say so and name the real fix (billing), rather than implying a code change solves it.

---

## 2. Commands

```bash
pnpm install                 # respects pnpm-workspace.yaml allowBuilds (see §5)
pnpm dev                     # turbo dev: daemon (tsx watch) + Electron (electron-vite)
pnpm build                   # turbo build: all packages + daemon esbuild bundle + renderer
pnpm typecheck               # turbo typecheck (dependsOn ^build)
pnpm package                 # build + electron-builder → desktop app

# Per package (run from repo root)
pnpm --filter @yuri/daemon test
pnpm --filter @yuri/memory-engine build
```

Quick local typecheck of one app without turbo overhead:
`cd apps/daemon && ../../node_modules/.bin/tsc --noEmit`.

---

## 3. Where things live

| Concern | File(s) |
|---|---|
| WS server, Gemini Live session, engagement gate, speaker ID, screen frames | `apps/daemon/src/server.ts` |
| Config resolution (DEFAULT ← config.json; `.env` imported ONCE, then ignored) | `apps/daemon/src/config.ts`, `apps/daemon/src/settings.ts` |
| Shared config/types (single source of truth) | `packages/shared-types/src/config.ts` |
| Live system prompt assembly | `apps/daemon/src/system-instruction.ts` |
| Voice-callable tools | `apps/daemon/src/agents/tool-agent.ts` |
| The "thinker" brain, opencode (one brain of several now: see "The brain (pluggable)") | `apps/daemon/src/brain/opencode-brain.ts`; the router-facing wrapper `opencode-adapter.ts` (`opencodeAsBrain`) |
| The `Brain` contract (interface, capabilities, `BrainUnavailable`/`BrainTimeout`, `StageEvent`, `ThinkerStatus`/`BrainStatus`, spoken failure strings) | `apps/daemon/src/brain/brain.ts` |
| `ai.brain` → ordered `BrainChoice[]` (parse/validate, per-agent `BRAIN_DEFAULTS`, tiers + efforts) | `apps/daemon/src/brain/brain-choice.ts` (types in `packages/shared-types/src/config.ts`) |
| Tier choice (`thinkTier`, `jobTier`, `pickTier`, `tierModel`, `describeTier`; pure, no model call) | `apps/daemon/src/brain/tiers.ts` |
| `BrainRouter` (the one thing callers see: fallback walk, capability skips, tier escalation/step-down, think-wide deadline, id routing, `BrainTasks` live progress, `cancelTask`, `agentsInfo`) | `apps/daemon/src/brain/brain-router.ts` |
| CLI brains, built once for the daemon (run registry, per-brain approvals + questions with distinct id prefixes, the endpoint's `ask`/`approval_prompt`/`/agy/approve` hooks, startup sweep) | `apps/daemon/src/brain/cli-brains.ts` |
| Per-run plumbing shared by Claude and agy: run registry + bearer tokens, 0600 run files, approval cards, `yuri_ask_user` forms | `apps/daemon/src/brain/{runs,run-files,run-approvals,run-questions}.ts` |
| Claude Code brain (`claude -p` stream-json: argv, `runClaude`, stream parser, exact-only "Always" rules in Yuri's own `--settings`, `ClaudeBrain`) | `apps/daemon/src/brain/claude/*` |
| Antigravity (agy) brain (argv, `runAgy`, stream parser, `/agy/approve` `brain_` handler, Yuri-owned think workspace + hooks, `AgyBrain`) | `apps/daemon/src/brain/agy/*` |
| Yuri's tools (`yuri_recall`, `yuri_remember`, `yuri_ask_user`, `yuri_delegate`, …) served as MCP to CLI-brain runs, by the same handlers as `/plugin/*` | `apps/daemon/src/connectors/brain-tools.ts`, `plugin-routes.ts` |
| Renderer: brain choice ⇄ settings (`fromSetting`/`toSetting`), progress text and stage chips, `brain_tasks` store, Settings → Her brain | `apps/desktop-ui/src/renderer/lib/{brain-choice,brain-progress}.ts`, `stores/brainTasks.ts`, `components/views/SettingsSections.tsx`, `components/home/InMotionCard.tsx` |
| Pinned opencode binary (`OPENCODE_VERSION`, npm tarball URLs + sha256, fetch into `~/.yuri/opencode/<version>/`) | `apps/daemon/src/brain/opencode-binary.ts` |
| Yuri's private opencode server (spawn/reuse/stop, ownership proof, schema check, state/password/root files, retiring the v1 shared server) | `apps/daemon/src/brain/opencode-runtime.ts` |
| That server's config + env (`OPENCODE_CONFIG_CONTENT`: plugin, `yuri` MCP, disabled `yuri-notch`; `OPENCODE_DB`; isolated XDG dirs) | `apps/daemon/src/brain/brain-config.ts` |
| v2 client with HTTP Basic auth | `apps/daemon/src/brain/opencode-client.ts` |
| Per-session permission rules (`readonly`, `default`, `routine-allow`) | `apps/daemon/src/brain/permission-profiles.ts` |
| v2 `permission.*` events → `PermissionRequest` (cards, toasts, readback) | `apps/daemon/src/brain/permissions.ts` |
| v2 forms (questions from her own sessions) → `agent_question` cards and replies | `apps/daemon/src/brain/forms.ts` |
| "Open in terminal" (pinned binary on one of her sessions in a new iTerm tab; password via a 0600 file) | `apps/daemon/src/brain/open-terminal.ts` |
| Workers an opencode session may delegate to (names, labels) | `apps/daemon/src/brain/workers.ts` |
| Memory extraction (post-conversation) | `apps/daemon/src/brain/extract-memory.ts` |
| SQLite stores + schema | `packages/memory-engine/src/{db,conversation-store,person-store,…}.ts` |
| The one continuous thread (day rows, summaries, kv watermark, one-time migration) | `packages/memory-engine/src/{thread-store,thread-migration,day-key}.ts` |
| Day compaction (past days → summaries) | `apps/daemon/src/thread/{day-compactor,compaction-plan}.ts` |
| Week / month roll-ups: period math + readiness, the roller (caps, Activity entries), which lines cover older days | `apps/daemon/src/thread/{periods,period-roller,summary-coverage}.ts`; store `packages/memory-engine/src/period-store.ts` |
| Persisted Activity log (7 days) and its paging | `packages/memory-engine/src/activity-store.ts`, `apps/daemon/src/activity-page.ts`; renderer `lib/activity-history.ts` (merge, filter, Clear) |
| Memory graph glow sprites (texture cache, node look) | `apps/desktop-ui/src/renderer/lib/glow-sprite.ts` |
| CONVERSATION SO FAR prompt block + its char budgets | `apps/daemon/src/thread/conversation-so-far.ts`, `apps/daemon/src/brain/conversation-budget.ts` |
| Speaker voiceprints (WeSpeaker ResNet34 on onnxruntime-node, with a Kaldi fbank port) | `packages/voice-engine/src/{speaker-id,fbank}.ts` |
| Who spoke (match / close call / new voice, confident-only enrolment), continuous-mode turn attribution, `remember_speaker` split/merge, `remember_pronouns`, opt-in clips, threshold calibration on your own clips (`pnpm --filter @yuri/daemon speaker-eval <dir>`); Settings → Voice match / Keep voice clips, Known voices (`get_voice_profiles` → `voice_profiles`, asker only; re-broadcast after a teach save) / Teach Yuri a voice | `apps/daemon/src/{speaker-match,remember-speaker,voice-clips,voice-teach,speaker-eval,speaker-eval-cli}.ts`; renderer `components/views/{KnownVoices,VoiceTeach}.tsx`, `lib/voice-teach.ts`, `stores/voiceTeach.ts` |
| MCP client + transports | `packages/mcp-client/src/{client,transport,types}.ts` |
| MCP lifecycle in daemon | `apps/daemon/src/mcp/server-manager.ts` |
| Connector hub (Integrations: platform servers, Keychain secrets, OAuth, write approvals) | `apps/daemon/src/connectors/{hub,secret-store,oauth-flow,local-process,sign-in,tool-index}.ts`; wired in `server.ts startConnectors()` |
| Pure connector logic (catalog, manifests, write policy, OAuth/PKCE, summaries) | `packages/connectors/src/*` (`@yuri/connectors`) |
| Loopback endpoint (the `yuri` MCP for opencode and Claude Code, `/plugin/*`, per-run-bearer `yuri_*` brain tools, `/agy/approve`, Reach) + Claude Code's per-run `--mcp-config` (agy reaches it through a Yuri-owned workspace `.agents/mcp_config.json`, thinks only: agy's headless mode does run MCP, each call just needs a permission, which that workspace's hook grants) | `apps/daemon/src/connectors/{endpoint,consumers}.ts` |
| The `yuri` plugin's calls into the daemon (brief, memory, notes, notify/ask, delegate, `grant.check`) | `apps/daemon/src/connectors/plugin-routes.ts` |
| The `yuri` opencode plugin (loaded only by Yuri's server: tools, context hook, evaluate hook, `execute.before` session stamp; bundled to `dist/index.js` + `dist/package.json`, loaded as that DIRECTORY) | `packages/opencode-plugin/src/*` |
| Voice connector tools | `apps/daemon/src/connectors/voice-tools.ts` |
| Integrations view | `apps/desktop-ui/src/renderer/components/views/{IntegrationsView,ConnectorPanel,AddConnectorForm,connector-ui}.tsx`, `stores/integrations.ts` |
| Home calendar glance (today/tomorrow events via the `google-calendar` connector's `get_events`; no Gemini; `__fixtures__/get-events.txt` is derived from workspace-mcp 2.1.0 source, not a live capture) | `apps/daemon/src/home/calendar-glance.ts`; started by `server.ts startHome()` after connectors settle |
| Background tasks | `apps/daemon/src/tasks/task-scheduler.ts` |
| Spending: per-agent usage adapters (`fromOpencodeStep`, `fromClaudeResult`, …), the ledger + `SpendState`, the daily-budget gate (`SpendGuard`, kv `spend_ack_day`) | `apps/daemon/src/spend/{usage,ledger,guard}.ts`; store `packages/memory-engine/src/spend-store.ts`; wired in `server.ts` (`overBudgetGate`, `spendChanged`) |
| Per-session opencode usage tally (sums `session.step.ended` cost/tokens for her thinks and jobs) | `apps/daemon/src/brain/usage-tally.ts` |
| Home deck (Next up · Needs you · In motion · Routines today · Lately cards, local clock, day dial + popover, quick chips, Spend pill/panel) | `apps/desktop-ui/src/renderer/components/home/*.tsx` (mounted by the Home view) |
| Home pure logic (card models, day dial, layout, quick-actions bus, time text; fixtures shared by tests) | `apps/desktop-ui/src/renderer/lib/home/*.ts` |
| Spend formatting/helpers for the pill and panel | `apps/desktop-ui/src/renderer/lib/spend.ts` |
| Spend and calendar glance renderer state (`spend_state`, `calendar_glance`) | `apps/desktop-ui/src/renderer/stores/{spend,calendar}.ts` |
| Home styling (cards, dial, chips, spend) | `apps/desktop-ui/src/renderer/styles/home.css` |
| Routines (schedule math, runner, grants/auto-approve, delivery, service, memory guard, WS contract) | `apps/daemon/src/routines/*.ts`; running-task descriptions `apps/daemon/src/tasks/task-view.ts`; wired in `server.ts startRoutines()` |
| Specialists (service + agent checks, run pin helpers, roster block + name match, Yuri's roster tools, WS contract) | `apps/daemon/src/specialists/{service,validate,run,roster,yuri-tools,ws-contract}.ts`; type + validation `packages/shared-types/src/specialist.ts`; store `packages/memory-engine/src/specialist-store.ts` (tables `specialists`, `specialist_versions`) |
| Specialist judgment, policy, imports and hand-back review | `apps/daemon/src/specialists/{hard-lines,rules,judge,judge-prompt,import,handback}.ts`; Claude sandbox `apps/daemon/src/brain/claude/sandbox.ts`; decisions/policy store `packages/memory-engine/src/specialist-decision-store.ts` |
| Orchestrated job groups (parallel specialists, combined announcement) | `apps/daemon/src/job-groups.ts` |
| Specialist mini orb + ticker (particle renderer in specialist colour, 30fps visibility-aware loop) | `apps/desktop-ui/src/renderer/components/shell/SpecialistOrb.tsx`, `lib/specialist-orb.ts`, `lib/orb-ticker.ts` |
| Run drawer (right-side run panel over conversation on satellite / In motion click) | `apps/desktop-ui/src/renderer/components/shell/RunDrawer.tsx`, `stores/runDrawer.ts`, `styles/run-drawer.css` |
| End-to-end suite (temp-HOME daemon harness, scripted fake brain standing in for opencode, `e2e_tool_call` test door, live Gemini text tests; test mode compiled OUT of the shipped `dist/` by `__YURI_E2E_BUILD__`, only `build:e2e` → `dist-e2e/` has it) | `apps/e2e/*` (see its README), `apps/daemon/src/{e2e-mode,e2e-build.d}.ts`, `apps/daemon/src/brain/fake-brain.ts` |
| Team page (Live constellation + run panel, Specialists, Agents, History) and the satellites around the orb | `apps/desktop-ui/src/renderer/components/views/{TeamView,SpecialistForm}.tsx`, `components/views/team/*`, `components/shell/Satellites.tsx`; pure `lib/team/{constellation,specialist-ui}.ts`, `lib/satellites.ts`; store `stores/specialists.ts`; styles `styles/{team,satellites}.css` |
| Team decisions | `apps/desktop-ui/src/renderer/components/views/team/DecisionsTab.tsx`; pure `lib/team/decisions.ts` |
| Routine store (tables + queries) | `packages/memory-engine/src/routine-store.ts` |
| Routines view, form, result card, store | `apps/desktop-ui/src/renderer/components/views/{RoutinesView,RoutineForm}.tsx`, `components/RoutineResultCard.tsx` (mounted by `Dashboard.tsx`), `stores/routines.ts` |
| Ambient awareness: focus watcher (+ window-title document / browser URL), agent-session forwarder, opt-in screen sampler, "Around you" block, `yuri_what_happened` | `apps/daemon/src/awareness/{focus-dedupe,focus-detail,focus-watcher,agent-forward,frame-hash,sampler-policy,screen-sampler,context-block,what-happened}.ts`; store `packages/memory-engine/src/awareness-store.ts` (table `awareness_events`, 30 d); config `packages/shared-types/src/awareness.ts` (`awareness` section) |
| Proactive suggestions (pure detectors, gate, service) and their cards | `apps/daemon/src/awareness/{detectors,suggestion-service}.ts`; renderer `lib/suggestions.ts`, `stores/suggestions.ts`, `components/SuggestionCard.tsx` |
| Lessons (store + score, prompt block, `yuri_learn`, `yuri_self_edit`, weekly consolidator) and the What I've learned list | `apps/daemon/src/lessons/{lesson-score,lessons-block,self-edit,consolidator}.ts`; stores `packages/memory-engine/src/{lesson-store,playbook-version-store}.ts`; renderer `stores/lessons.ts`, `LessonsSettings` in `components/views/SettingsSections.tsx` |
| Retention for tables nothing else prunes (spend, work log, routine runs, day-keyed counters) | `packages/memory-engine/src/retention.ts`; run hourly from `server.ts` |
| Electron main (windows, tray, screen capture, daemon spawn) | `apps/desktop-ui/src/main/index.ts` |
| Renderer UI shell (rail · stage · orb · dock) | `apps/desktop-ui/src/renderer/components/{shell,views,ui}` |
| Memory vault (files, index, Obsidian) | `apps/daemon/src/vault/*` |
| Per-project memory (hub, notes, log, brief, bootstrap) | `apps/daemon/src/projects/{project-memory,agent-brief,bootstrap}.ts` |
| Memory graph | `apps/daemon/src/memory-graph/*`, renderer `components/views/{MemoryView,MemoryGraphCanvas}.tsx` |
| Design system (tokens, all styling) | `apps/desktop-ui/src/renderer/styles/*.css` |
| Orb geometry + state derivation (pure) | `apps/desktop-ui/src/renderer/lib/orb.ts` |
| Avatar choice (orb ⇄ Mochi; localStorage `yuri_avatar` + `yuri-appearance` bus) and what both bodies read/publish per frame | `stores/appearance.ts`, `components/shell/Avatar.tsx`, `lib/presence.ts` (renderer) |
| Mochi companion avatar (SVG, moods, gaze, blink, poke) | `components/shell/Mochi.tsx`, `lib/mochi.ts` (pure), `styles/mochi.css` (renderer) |
| Mochi Peach variant (showcase art, a scene per state via `peachScene`) | `components/shell/MochiPeachArt.tsx`, `styles/mochi-peach.css` (renderer); same loop as Mochi (`variant="peach"`) |
| Renderer state / transport | `apps/desktop-ui/src/renderer/{hooks,stores,lib}` |
| Mic → daemon socket | `apps/desktop-ui/src/renderer/hooks/useDaemonSocket.ts` |
| Utterance segmentation / audio | `apps/desktop-ui/src/renderer/lib/audio.ts` |
| Agent watch, Node-only entry `@yuri/agent-watch/node` (hook server on Unix socket `~/Library/Application Support/AgentNotch/hook.sock`, sh bridge `bin/agent-notch-hook`, JSON-hooks installer, adapters claude/antigravity/hermes and opencode (which only removes the old v1 plugin file), session registry, `WatchEngine`) | `packages/agent-watch/src/node/*` |
| `DaemonAgentWatch` (hosts the engine; `aw-` requests on the permission channel; the user's OpenCode sessions fed in by `OpencodeWatch`) | `apps/daemon/src/notch/agent-watch.ts` |
| `OpencodeWatch` (the user's own v2 background service via `Service.discover`, never started: rows, approvals, forms, sends, Recent, transcripts) | `apps/daemon/src/notch/opencode-watch.ts` |
| Read-only SQLite opener for Antigravity / Hermes history | `apps/daemon/src/notch/readonly-db.ts` |
| Voice approval (owner-only `answer_approval` rules) | `apps/daemon/src/notch/voice-approval.ts` |
| Agent-watch renderer state / the user's own sessions in the notch | `apps/desktop-ui/src/renderer/stores/agent-watch.ts`, `notch/user-sessions.ts` |
| Agent reach, Node side: iTerm AppleScript (`typeIntoITerm` sends, `openTab`, focus, `promptState`), transcript readers, launch/resume/hand-off commands, per-agent capabilities, Recent (past sessions per agent), Hermes adapter | `packages/agent-watch/src/node/{iterm,transcripts,launch,capabilities,recent}.ts`, `adapters/hermes.ts` |
| Agent actions (`ActionBroker`: propose/confirm/expire), voice tools for them, agent→user questions, per-agent endpoint tokens, `AgentPlugins` (owns the one broker/floor/queue; all `agent_*` handlers) | `apps/daemon/src/notch/{actions,voice-actions,agent-asks,agent-tokens,agent-plugins}.ts` |
| Notch session pane (pure models, composer/confirm strip, Files/History tabs) and Recent tab | `apps/desktop-ui/src/renderer/notch/{session-panel,session-view,session-files,recent}.ts`, `NotchSessionPane.tsx`, `NotchRecent.tsx` |
| Standalone Agent Notch skeleton (own Electron main running `WatchEngine`, reuses the renderer notch UI via `@yuri-ui` alias; no daemon/voice; `pnpm --filter @yuri/notch dev:standalone`; NEVER run alongside Yuri's notch watch — both bind `hook.sock`; not in `pnpm package`) | `apps/notch/` |
| Yuri IDE, daemon side: store (`packages/memory-engine/src/ide-store.ts`, tables `ide_*`), service, WS contract, approvals (`ide-`), opencode on the USER's service, notch rows, import, boot | `apps/daemon/src/ide/{service,ws-contract,approvals,boot,rows,import,env,paths}.ts`, `ide/agents/{core,claude-launcher,claude-chat,opencode}.ts`; types `packages/shared-types/src/ide.ts` |
| Yuri IDE session host: a DETACHED process (`dist/yuri-ide-host.cjs`) owning every PTY (node-pty) and Claude chat (Agent SDK) so sessions survive daemon restarts; 0600 socket `~/.yuri/ide/host.sock`; reused only when `ping` reports the daemon's bundle hash; the daemon never stops it, Electron main does on quit | `apps/daemon/src/ide/host/*`, `ide/{host-runtime,host-client}.ts`; hook plugin `apps/daemon/resources/yuri-ide-events/` (bridge is `.cjs`) |
| Yuri IDE editor, daemon side: file explorer (`IdeFiles`: project-relative paths, symlink-safe writes, stale-mtime saves, 30 s file list + fs.watch), gitignore frames, search (`rg` argv, JS fallback), regex symbol index, git status/stage/discard/file versions, worktree create (`.worktree/<name>`), language servers (pinned gopls / typescript-language-server / jdtls under `~/.yuri/ide/lsp`, method allowlist) | `apps/daemon/src/ide/{editor,editor-contract,fs,gitignore,search,symbols}.ts`, `ide/git/{git,worktree}.ts`, `ide/lsp/{install,specs,connection,manager}.ts` |
| Yuri IDE git / worktrees / PRs / terminals, daemon side: git (commit, push/pull --ff-only/fetch, branches + checkout incl. tracking a remote, graph, commit files, stash; refs and hashes validated before argv; stage/unstage/discard use `--literal-pathspecs` so `*` / `:(top)` can't reach outside a subfolder project), AI commit message (`claude -p` haiku, no tools, diff on stdin, run in an empty temp dir with `--setting-sources user` so a repo's own `.claude/` hooks never run, transcript deleted), worktrees (`.worktree/<dir>`, `wt-N` suggestions, `.worktreeinclude`, setup script written to `<git-dir>/yuri-ide/` and run in a terminal, cleanup script before removal — failure keeps it, `dirty` asks before `--force`, sync with `git worktree list` at boot), PRs via the user's `gh` (user text as one `--body=` / `-f key=` arg; merge pinned with `--match-head-commit`; CI logs fetched only from the PR's own host; briefs in `<git-dir>/yuri-ide/briefs/`), plain terminals (`ide_terminals`, ids `t_…`, PTYs in the session host), project scripts (npm/pnpm/yarn/bun, Go, Maven/Gradle + JDK) | `apps/daemon/src/ide/{git-contract,github,scripts}.ts`, `ide/git/{git,commit-message,worktree,worktree-setup}.ts` |
| Yuri IDE editor, renderer: tabbed panes (dockview, lazy chunk with Monaco), editor + diff panels, LSP client (Monaco providers over the WS), files view + tree actions, search, quick open (⌘P, `@` symbols), Changes panel; Trash via main `ide-trash` (`main/ide-trash.ts` guard) | `components/ide/{Workspace,EditorPanel,DiffPanel,PanelTab,FilesView,FileTree,SearchPanel,QuickOpen,ChangesPanel}.tsx`, `lib/ide-{lang,monaco,monaco-theme,lsp,lsp-convert,panels,diff,files,git}.ts`, `stores/ideWorkspace.ts`, `styles/ide-editor.css` |
| Yuri IDE team mode and agent control, daemon side: role library (6 built-ins, custom roles in IDE settings, per-repo switches), lead/member prompts, harness brief, coordination log (`~/.yuri/ide/tasks/<k_id>.jsonl`, 0600), `TeamOrchestrator` (tasks, hires as Claude terminal sessions with role flags + a 0600 `--append-system-prompt-file`, routed messages typed in once a member's turn settles, gates — reused on replay, refused on a paused/ended task, 6 h timeout — finish/cancel/pause/resume, hook-driven member state and required skills, reconcile after a host restart); agent control tools (scope = the caller's project tree; sessions/worktrees/terminals/notify; spawn limited to 16 per tree, extra args only `--model`/`--effort`; read-only members cannot spawn/prompt/move/close/run shell); the opencode client-MCP bridge (`@opencode/client/mcp`, one connection per folder with an IDE opencode session, caller = opencode's own `sessionID`); WS `team-contract.ts` | `apps/daemon/src/ide/team/{roles,prompt,harness,log,orchestrator,team-tools}.ts`, `ide/control/{inject,scope,tools,terminal-tools,dispatch,relocate,opencode-mcp}.ts`, `ide/team-contract.ts`; store tables `ide_tasks`, `ide_task_members`, `ide_task_gates` (+ `ide_sessions.parent_session_id`, `created_by`) |
| Yuri IDE agent control socket: `~/.yuri/ide/agent-control.sock` (0600) in the SESSION HOST, so calls survive a daemon restart; checks `{sessionId, token}` against sha256 grants the daemon registers per session start (`control.grant`/`control.revoke`), forwards `control_call` host events, answers `control.reply`; only `team_request_gate` is replayed to a new daemon; ≤ 32 calls in flight per connection, 10 min per non-gate call; `pty.deliver` (first / settled, never into a permission menu); `hook` events. The stdio MCP proxy is `resources/yuri-ide-events/scripts/control.cjs` (server `yuri-ide`), given per session by `--mcp-config` (terminal) / SDK `mcpServers` (chat) with `${YURI_IDE_*}` placeholders ONLY — the SDK serialises `mcpServers` into argv — and the token in the child env; `create_terminal`/`write_terminal` are not auto-allowed | `apps/daemon/src/ide/host/control-server.ts`, `host/{main,events,pty-manager,protocol}.ts`, `ide/control/inject.ts` |
| Yuri IDE team UI: task tab (gate bar, team graph, coordination timeline, member terminal + note box, swappable panes), New Task, role library, sidebar task rows and nested agent-started sessions | `apps/desktop-ui/src/renderer/components/ide/team/{TaskPanel,NewTaskDialog}.tsx`, `lib/ide-team.ts`, `lib/ide-sidebar.ts`, `styles/ide-team.css` |
| Yuri IDE history, titles, plans, usage, installed items (Phase 5, daemon): past Claude transcripts per project (`~/.claude/projects/<slug>`, slug = path with every char but `[A-Za-z0-9-]` → `-`; subfolder slugs scanned, kept only when the recorded cwd is inside the project), opencode history from the user's service, resume (re-opens an IDE session that has it), title sync every 5 s by transcript mtime (`customTitle` › `aiTitle`, never over a name the user set), plans (`~/.claude/plans/*.md`), usage (Claude tokens from transcripts, de-duped by message+request id, NO prices; plan limits via the SDK's experimental usage call in the host op `usage.limits` with a silent prompt — no model call; opencode tokens/cost as its messages report; never Yuri's spend ledger), Claude skills/plugins/MCP/agents + marketplaces (actions only via `claude` CLI argv on click, refs `^[A-Za-z0-9][A-Za-z0-9._@/:+-]*`), opencode agents/commands/MCP (read-only, jsonc), auto-archive after 5 idle days (hourly; never pinned/running/live-task sessions), `cleanSettingsPatch` | `apps/daemon/src/ide/{history,plans,usage,archive,extras-contract}.ts`, `ide/extensions/{cli,claude,opencode}.ts` |
| Yuri IDE app chrome (Phase 5): shortcuts (`IDE_HOTKEYS`, user overrides in IDE settings, ⌘⇧Y stays the Dashboard's), zen mode and sidebar toggles, zoom, notifications (done / needs you, not for the session in view), Dock badge, keep-awake (`powerSaveBlocker`, released 60 s after the last session stops; never a root helper), History / Plans / Usage / Extensions / Shortcuts / Settings views, session context menu + Archived list; main IPC `ide-keep-awake`/`ide-badge`/`ide-zoom`/`ide-notify` | `apps/desktop-ui/src/renderer/lib/{ide-hotkeys,ide-notify,ide-extras}.ts`, `components/ide/extras/*.tsx`, `styles/ide-extras.css`, `main/ide-os.ts` |
| Yuri IDE Phase 6 (parity gaps): Home project (fixed id `home` = the home folder, first, never removed; no file index/search/symbols/LSP over it), validated project/group patches (`cleanProjectPatch` never passes `path`; gradients = 8 built-in ids or `custom:#rrggbb:#rrggbb`), main's `ide-trash` allow-list (the daemon writes `~/.yuri/ide/trash-roots.json` 0600 on every state change: every project/worktree but Home + `~/.claude/{skills,agents,projects}`; main requires the realpath'd parent strictly inside a root, fails closed without the file), session names pushed back (`custom-title` line in the Claude transcript, `session.update` title in opencode), host revokes a grant on PTY exit, `create_terminal` cwd by realpath; renderer: groups/badges/edit dialogs, drag to reorder, command palette + project/session pickers (⌘⇧P, ⌘O, ⌘⇧O / `#`) | `apps/daemon/src/ide/{trash-roots,project-patch}.ts`, `packages/memory-engine/src/ide-store.ts` (`ensureHomeProject`), `apps/desktop-ui/src/main/ide-trash.ts`; renderer `components/ide/{ProjectDialogs,Palette}.tsx`, `lib/ide-{gradients,reorder,palette}.ts` |
| Yuri IDE renderer: whole-window mode (`stores/mode.ts`, ⌘⇧Y), shell + corner avatar, sidebar, session pane, chat, terminal; types mirrored in `lib/ide-types.ts` | `apps/desktop-ui/src/renderer/components/ide/*`, `stores/{ide,mode}.ts`, `lib/ide-{messages,types,sidebar,chat,avatar}.ts`, `styles/ide.css`; manual walk `docs/TESTING-yuri-ide.md` |

A config field touched in the UI generally flows: **renderer store → `sendRawJSON({type:'update_*'})`
→ daemon handler → `saveConfig()` → `~/.yuri/config.json`**, and back via an `*_config` /
snapshot message on connect.

---

## 4. The daemon ⇄ UI contract

The renderer and daemon talk over one WebSocket (`ws://localhost:9600`). When you add a
message type, handle it on **both** sides:
- Daemon emits via `this.send(ws, {...})` or `activityLog.onChange`; handle inbound in
  `server.ts handleMessage`.
- Renderer handles inbound in `useDaemonSocket.ts` (`switch (payload.type)`) and sends via
  `sendRawJSON`.

Existing inbound-to-UI types include: `audio`, `user_transcription`, `model_transcription`,
`status`, `interrupted`, `engagement`, `person`, `engagement_config`, `activity`,
`activity_snapshot`, `memory_sync`, `mcp_servers_update`, `project_dirs`, `error`, `session`,
`backend_tool_start`/`backend_tool_end`, `thread` (a page of the one conversation), `day_archive`
(one archived day's messages).
Renderer → daemon voice messages: `utterance` (gated modes, and continuous for speaker ID; `herVoice: true`
when any frame was captured while her playback was audible — the daemon then skips speaker ID for it, since
the echo guard only knows when Gemini stopped SENDING, not when the speakers stopped), `audio` (raw stream,
continuous mode only), `user_interrupted` (barge-in), `audio_route` (`{headphones}`). History requests:
`get_thread` (paged, answered by `thread`) and `get_day_archive` (answered by `day_archive`).

**Thinker messages.** Daemon → UI: `thinker_status` (`{status}`, on join and on every change; `state` is
`ready` | `idle` | `downloading` (first fetch of the pinned binary) | `version_mismatch` (`{found, schema}`:
`schema: true` = the user's opencode migrated the shared DB past the pin) | `failed` (`{detail?}`)). UI →
daemon: `brain_open_terminal` (`{sessionId, directory}`), answered to the ASKING window only by
`brain_open_terminal_result` (`{ok, error?}`). **Pluggable brain additions.** `thinker_status` also carries `statuses`
(`BrainStatus[]`, primary first, one per configured brain: `{agent, state, detail?, version?}`); `status` stays the primary's,
exactly as before. A CLI brain's states are `ready` | `idle` (not checked yet) | `failed {detail}` (not installed, too old,
not signed in). UI → daemon `update_settings` accepts `settings.brain` (`{primary, fallbacks?, smartTiers?}`, validated by
`parseBrainSetting`; an invalid field is answered through `settings_config.errors`, valid ones still save); a save re-announces
`thinker_status` and warms a newly chosen brain. `get_thinker_models` takes `{force?: true}` (Settings → Refresh re-checks a
FAILED CLI agent, not just its models) and is answered by `thinker_models` with opencode's `providers`/`available` as before plus
`agents[]` (`{agent, status, capabilities, models (with the efforts each offers), defaults}`). `brain_tasks` /
`cancel_brain_task`: see "Brain progress messages". Card ids by owner: opencode `per_…`, Claude `cperm_<uuid>`, agy `aperm_<uuid>`;
CLI-brain questions are `yuri-form-cq_c_<uuid>` (Claude) / `yuri-form-cq_a_<uuid>` (agy), so the prefix names the brain and
`handlePermissionReply` / the form reply path keep their order (`aw-` → `yuri-` → brain, the router dispatching by prefix).
`/agy/approve` hands ids `brain_<run id>` (the `YURI_AGY_JOB` of a brain run) to `agyBrainApprove`, everything else to the agy
WORKER path as before. Spend rows from her own CLI-brain jobs carry `source: 'brain-job'` (workers' jobs stay `job`, `delegated`
is unchanged), which is how the Spend panel shows "Yuri (Claude Code)" / "Yuri (Antigravity)" apart from workers; the renderer
`SpendSource` mirrors it. Questions from Yuri's OWN opencode sessions (v2 forms) ride
the agent-question messages: `agent_question` with `who: 'Yuri'` and an id prefixed `yuri-form-`
(broadcast, and replayed in the join snapshot; a question may carry `custom: true`, which adds an "Other…"
field, and `askedAt` stays fixed across snapshots so a half-filled card is not remounted),
`agent_question_reply` (answers may be `string[]` for `yuri-form-` ids; the daemon joins them for every other id)
routed by that prefix to `session.form.reply` on her server, then `agent_question_resolved`. A reply that does not land is logged
once and the card re-sent so it unlocks.

**The socket is a data link; voice is a separate session.** Every window opens its socket at launch
(no mic) and keeps it, reopening with backoff if it drops (`lib/link.ts`), so every page loads with
voice off. Connecting NEVER starts Gemini — opening the app costs no quota. `start_session` makes
that window a voice client and starts the one shared Live session if none is up; `stop_session`
(Disconnect) leaves it, and the daemon finalizes + closes the session once no voice client remains
(also when the last voice window's socket closes). A stop during a start or reconnect is deferred
and re-checked when it lands. The rules are `shouldStartSession` / `endSessionAction` /
`primaryAfterVoiceChange` / `primaryAfterClaim` in `session-owners.ts`; primary is moved onto a
voice window, and a voice-off window's `claim_session` is ignored while another has voice, so a
voice-off one (the hidden tray) never holds it. The daemon broadcasts `session` `{active}`: `true`
when established, `false` when it failed or gave up (and then it is fully closed) — the renderer
stops its mic on `false`. It is NOT sent for a deliberate stop nor in the join snapshot (either
would race a Connect pressed right after and switch it off). `error` no longer closes the socket.
Messages sent while the link is not open are queued (capped at 100, oldest dropped), kept across a
drop and flushed on open. In the renderer, `connection.status` is the VOICE state (pill, orb, mic,
composer); `connection.link` (`down|connecting|up`) is the socket — pages that only read data wait
on `link`, never on `status`. `link` reads `down` only after 3 failed attempts in a row or 5s of
them, so a daemon still starting does not flicker.

**Only the renderer may open the socket** (`socket-auth.ts`, ws `verifyClient`): any web page can reach
loopback. An upgrade needs an allowed Origin (`file://` packaged — what Electron sends; loopback http(s)
in dev; never `null`) AND this launch's token as `?token=`. Main generates the token and forks the
daemon with `YURI_DAEMON_TOKEN` + `YURI_ALLOWED_ORIGINS=file://`; the daemon deletes it from its env
before spawning anything. A daemon without one (dev: turbo starts it) makes its own. Either way it
writes it to `~/.yuri/daemon-token` (0600) once listening, which is where main's `readDaemonToken`
finds it when it did not fork that daemon. Windows ask `getDaemonToken()` on EVERY (re)connect
(`lib/link.ts daemonUrl`) — a restarted daemon has a new token. A new socket client must use `daemonUrl`.

**Integrations messages.** Daemon → UI: `connectors_state` (the hub's views; sent on join and, debounced,
on every change) and `connector_custom_result` (`{ok, errors?}` answer to adding a custom connector).
UI → daemon: `connector_connect`, `connector_disconnect`, `connector_add_custom`,
`connector_update_custom` (`{id, manifest}`, answered by the same `connector_custom_result`),
`connector_remove_custom`, `connector_tool_mode` (handled in `server.ts`, parsed by
`parseConnectorMessage`). Views never carry a custom connector's static header values or literal env
values (`''`; a bare `{{token}}`-style env template is shown); `hub.updateCustom` reads a `''` back as
"keep the saved value" (`restoreMasked`). The id is fixed. An edit that changes the transport, account or
auth drops the saved sign-in (never sent to the new endpoint); one with `auth: none` is then reconnected
with its tool modes and label kept, any other waits for a new Connect. A cosmetic edit leaves the
connection alone. Connector writes ask on screen through a SECOND `ApprovalBroker`
(`connectorApprovals`, ids prefixed `yuri-conn-`) that rides the same `permission_*` messages;
`handlePermissionReply` routes it by the `yuri-` prefix. It is deliberately NOT reset in
`closeSession()` — background agents (opencode, Claude Code) hit connectors with no
voice session up — only on daemon shutdown.

**Spend messages.** Daemon → UI: `spend_state` (`{state: SpendState}`, `spend/ledger.ts`; broadcast on every
ledger change (debounced 2 s) and budget change, in the join snapshot, and the answer to `get_spend` for the
asker). UI → daemon: `get_spend`, `update_spend` (`{dailyBudgetUsd: number | null}`; `null` clears, ≤ 0 or
> 1000 is answered with `error`; saved to `config.json` `spend`). Over the budget, a new think or a
`dispatch_subagent` job asks first with a once-only `over_budget` card (`yuri-` id, `who: 'Yuri'`, on the
`permission_*` channel); a yes covers the rest of the local day (kv `spend_ack_day`), a no or the 2-minute
timeout leaves it unstarted, and with no window open it starts anyway (logged). Routine runs and delegated
jobs never ask.

**Brain progress messages** (`BrainTasks` in `brain/brain-router.ts`; renderer `stores/brainTasks.ts`, `lib/brain-progress.ts`).
Daemon → UI: `brain_tasks` (`{tasks: BrainProgress[]}`: every think / job / routine / study / roll-up while it runs and for 10
min after; BROADCAST on change, throttled to 4/s by `BrainTasks`, and in the join snapshot). UI → daemon: `cancel_brain_task`
(`{taskId}`; `BrainRouter.cancelTask`: a think aborts its controller and ends `cancelled` with no fallback, a job goes through
`jobManager.cancel`; unknown, finished and roll-up ids are ignored). Drawn by the Home In-motion card (her tasks first) and the
Doing pill (`liveThinkText`).

**Specialists messages** (`specialists/ws-contract.ts`, dispatched from `handleMessage` by `SPECIALIST_TYPES`, kept synchronous).
UI → daemon: `get_specialists`, `create_specialist {input}`, `update_specialist {id, patch}`, `delete_specialist {id}`,
`set_specialist_enabled {id, enabled}`, `undo_specialist_change {versionId}`, `get_specialist_history {specialistId?, before?, limit?}`
(limit 1–200, default 50). Daemon → UI: `specialists_state {specialists, changedByYuri, seenChangesAt?}` (join snapshot + BROADCAST, debounced 250 ms),
and to the ASKING window only `specialist_op_result {requestId, ok, id?, errors?}`, `specialist_history {requestId, rows, hasMore}`, `specialist_decisions {requestId, rows, hasMore, request}`, and `specialist_imports {requestId, offers}`. `get_specialist_decisions {requestId, specialistId?, before?, reasonType?, limit?}` (limit 1–200, default 50); `set_decision_verdict {id, verdict: 'wrong'|'always_fine'}`, `delete_specialist_rule {id}`, `add_specialist_rule {rule: {kind, pattern, decision, specialistId}}`, `update_specialist_rule {id, patch}` (kind fixed; both checked by `validateRuleInput`), `set_default_rule {key, enabled}` (shipped defaults only; hard lines have no key), `mark_decisions_seen`, `mark_specialist_changes_seen`. Daemon BROADCAST: `specialist_decision {row}` per new row and `specialist_policy {rules, decisionsSeenAt?, builtins: {hardLines, defaults: [{key, kind, pattern, decision, editorsOnly, enabled}]}}` (join snapshot too). Import requests: `get_specialist_imports`; dismiss with `dismiss_specialist_import {path}`.
Yuri raising a specialist to "allowed edits" asks with a `specialist_rights` card (`yuri-` id, once, never grouped: a solo kind
in `approval-groups.ts`, the fixture and `approval-burst.ts`). `BrainProgress` (`brain_tasks`) now carries `specialistId?`, `jobId?`,
`sessionId?`, `needs?`, `toolUseCount?`, `tokens?`; the Team page, satellites and In motion draw from `brain_tasks` alone.

**Routines messages** (`routines/ws-contract.ts`, handled by `handleRoutineMessage`). UI → daemon:
`create_routine`, `update_routine`, `pause_routine`, `resume_routine`, `delete_routine`,
`run_routine_now`, `skip_routine_today` (skips today's one remaining run), `preview_routine`, `get_routine_runs`, `stop_task`. Daemon → UI: `routines_state`
(broadcast on join and debounced on change), `tasks_state` (running tasks), `routine_op_result`,
`routine_preview`, `routine_runs` (these three answer the ASKING window only), `routine_result`
(`{cards}`, BROADCAST — only the Dashboard mounts the card, so it opens once) and `notify`
(`sendToPrimary` only, or every window raises its own notification).

**Calendar glance messages.** UI → daemon: `get_calendar_glance` (refreshes, answers the asker). Daemon → UI:
`calendar_glance` (`{glance: {status: 'ok'|'not_connected'|'error', events, fetchedAt, error?}}`; BROADCAST on every
refresh — every 10 min, when `google-calendar` becomes connected, or on request — and in the join snapshot). A failed
refresh keeps the previous events with `status: 'error'`. Renderer: `useCalendarStore.setGlance`.

**Approvals share one channel.** `permission_request` / `permission_reply` / `permission_resolved`
carry both opencode's approvals and Yuri's own (`approvals.ts`, ids prefixed `yuri-`, `who: 'Yuri'`,
empty `sessionId`). `handlePermissionReply` routes by prefix — keep it that way, or a click on one
of hers is sent to opencode and the tool call waits out its 2-minute timeout. The order is `aw-` first
(the agent-watch engine, for the user's own Claude Code / OpenCode / agy sessions; OpenCode's are
answered on the user's own service), then `yuri-` (the brokers), else Yuri's opencode server
(`session.permission.reply`); an `aw-` id sent to her server would wait out the same timeout.
Pending approvals are drawn ONE card per asking session (`approvalGroupKey`: `who` + session, else the
card's job id; a `yuri-conn-` card with neither, and the deliberate-yes kinds `routine_allow_changes` /
`destructive_shell` / `over_budget` / `specialist_rights` / `harness_proposal` / `self_change`, by their own id, never grouped; else `who`). Renderer `lib/approval-groups.ts`, notch
`notch/approval-batch.ts`, daemon `approval-burst.ts` (duplicated; both asserted against
`lib/approval-group-keys.fixture.ts` — change all three). Connector-write cards carry their caller's origin
(`CallOrigin`: her opencode `_meta` session, or the Claude Code `X-Yuri-Job` hint), display only. Allow all N /
Reject all N sit BELOW the list, answer `once` each (never `always`) and only the ids in view when enabled
(`lib/bulk-gate.ts`: list fits or was scrolled to its end; 750 ms off after a row joins). The daemon sends one
`notify` and at most one spoken note per group per 3 s burst; the `permission_request` cards still go out at once.

**Yuri IDE messages** (`apps/daemon/src/ide/ws-contract.ts`, renderer `lib/ide-messages.ts`; spec
`docs/superpowers/specs/2026-11-24-yuri-ide-design.md`). UI → daemon `ide_*` requests carry `requestId` and are answered
`ide_result {requestId, ok, error?, code?, data?}` to the ASKING socket only. Daemon → UI: `ide_state {state, status}`
(broadcast, debounced 250 ms, join snapshot), `ide_status`, `ide_chat_queue`, `ide_approval` / `ide_approval_resolved`,
`ide_opencode {available}`, `ide_session_exit`, and — to sockets that sent `ide_subscribe {sessionId}` only, batched 16 ms —
`ide_pty {sessionId, data}` and `ide_chat {sessionId, items}`. `ide_pty_input` / `ide_pty_resize` are never queued in the
outbox. IDE tool approvals ride the shared channel with ids `ide-…` (`who` = session name); `handlePermissionReply`
order is `aw-` → `ide-` → `yuri-` → brain. Questions, plans and forms stay in the IDE (`ide_approval` only). No timeout. Editor (`ide/editor-contract.ts`, all answered by `ide_result`; a file op's `{ok:false, error}` is DATA, the request
itself fails only for an unknown project or bad request): `ide_fs_{read_dir,list_files,read_file,write_file,rename,create_file,
create_dir,copy,import,trash_target,trashed,search}`, `ide_symbols_list`, `ide_git_{status,stage,unstage,discard,file_versions}`,
`ide_lsp_{ensure,request,notify}` (request/notify limited to `LSP_REQUESTS`/`LSP_NOTIFICATIONS`); worktrees are
created by Phase 3's `ide_worktrees_create` (below). Daemon BROADCAST: `ide_lsp_status {status}`, `ide_lsp_diagnostics {projectId,
languageId, uri, diagnostics}`. Trash: the daemon resolves the path (`ide_fs_trash_target`), main moves it (`ide-trash`,
refuses `/`, home and anything shallower than 3 segments), then `ide_fs_trashed` drops the file-list cache. Phase 3 (`ide/git-contract.ts`, all answered by `ide_result`; git/gh `{ok:false}` outcomes are DATA):
`ide_git_{stage_all,commit,generate_message,push,pull,fetch,branches,checkout,graph,commit_files,stash_list,stash_push,stash_apply,
stash_pop,stash_drop}` (`ide_git_file_versions` also takes `commit`/`oldPath`), `ide_worktrees_{list,suggest,create,remove,sync}`
(create → `{project, setupCommand, copied}`; remove fails with code `dirty` until `force`), `ide_pr_{lookup,session_links,detail,diff,
check_logs,write_brief,comment,line_comment,reply,resolve,review,merge}`, `ide_terminals_{create,open,restart,rename,remove}`,
`ide_scripts_read`. `IdeState` carries `terminals`; a terminal streams through `ide_subscribe {sessionId: <terminal id>}` like a session. Phase 4 (`ide/team-contract.ts`, answered by `ide_result`):
`ide_tasks_create {projectId, title, brief, approvalMode: 'gated'|'autonomous', roleIds?, rememberForProject?}` → `{task}`,
`ide_tasks_{cancel,delete,pause,resume} {taskId}`, `ide_tasks_messages {taskId}` → the coordination log, `ide_tasks_send {taskId, memberId, body}`,
`ide_tasks_resolve_gate {gateId, decision, note?}` (fails once answered), `ide_roles_update {taskRoles?, taskRolesDisabledByProject?}`,
`ide_roles_reset {roleId}`. Daemon BROADCAST: `ide_task_message {message}`. `IdeState` carries `tasks`, `taskMembers`, `taskGates`;
`settings.taskRoles` arrives seeded with the built-ins. An open gate makes the lead's (and the asking member's) notch row `asks`. Phase 5 (`ide/extras-contract.ts`, answered by `ide_result`; CLI outcomes `{ok:false, error}` are DATA):
`ide_history_{list,resume,trash_target}`, `ide_plans_{list,read}`, `ide_usage`, `ide_ext_{list,plugin,mcp_remove,trash_target}`,
`ide_market_{list,add,remove,update,install,updates}`. `ide_settings_update` now checks the app keys (`autoArchive`, `keepAwake`, `notifyDone`,
`notifyNeedsYou`, `zoom` 0.5–2, `hotkeys`). Voice `answer_approval` also answers the newest `ide-` TOOL card (owner only, never "always";
questions/plans/forms never by voice). Phase 6: `ide_chat_retract {sessionId}` → `{text} | null` (Esc: interrupt, and the unanswered user item comes back with
`removed: true`), `ide_chat_set_effort {sessionId, value}` (Claude chat; `low|medium|high|xhigh|max` or null; remembered in `chatDefaults`
like the model), `ide_chat_context {sessionId}` → `{used, max, rows}` | null, `ide_chat_task_read {sessionId, taskId}` → `{kind:'output', text,
truncated} | {kind:'unavailable'}` and `ide_chat_task_stop {sessionId, taskId}` (background tasks are `ChatItem` kind `task`); error items may
carry `signIn: true` (Claude auth failures, opencode `provider.auth`/401). `ide_usage` adds `opencodeLimits` (opencode's `usage.limits` for a
folder). `ide_projects_update` / `ide_groups_*` take only `cleanProjectPatch` / `cleanGroupPatch` fields; `ide_projects_remove {id:'home'}` fails.

**Activity paging messages** (`activity-page.ts`, `stores/activity.ts`). UI → daemon: `get_activity_page`
(`{request: {before?: {ts, id}, kinds?, statuses?, query?, limit?, seq}}`). Daemon → UI, ASKING window only:
`activity_page` (`{events, hasMore, request}`, newest first from the persisted `activity_events` table via
`ActivityStore.page`). The daemon clamps `limit` (1–200, default 100), drops unknown kinds/statuses and caps
`query` at 200 chars; `request` is echoed so the renderer drops any page whose `seq` is not its latest. The
live `events` ring (200, `refId ?? id`) is untouched; older pages live in a separate `history` list.

**Agent watch messages** (notch Phase 2; `handleAgentWatchMessage`, `voice_owner_*` in `handleMessage`).
UI → daemon: `agent_watch_install` / `agent_watch_remove` / `agent_watch_plan` (`{agent}`),
`agent_watch_status_get`, `agent_question_reply` (`{id, answers}`), `agent_request_release` (`{id}`,
"answer in terminal"), `voice_owner_get` / `voice_owner_set` (`{personId}`), and `permission_reply` with
`aw-` ids. Daemon → UI: `agent_sessions_state`, `agent_watch_status` (broadcast after install/remove,
else the ASKING window only), `agent_watch_plan` (asker only), `agent_question` /
`agent_question_resolved`, `voice_owner` (broadcast on set), and `aw-` `permission_request` /
`permission_resolved`. The join snapshot sends `agent_sessions_state`, one `agent_question` per pending
question and `agent_watch_status`; pending `aw-` approvals ride inside `permission_snapshot`.

**Agent actions / reach messages** (`AgentPlugins.handle` in `notch/agent-plugins.ts`, forwarded from `server.ts`).
UI → daemon: `agent_action_propose` (`{action}`), `agent_action_confirm` / `agent_action_cancel` (`{id}`),
`agent_focus` (`{sessionKey}`), `agent_transcript_get` (`{sessionKey, limit?}` or `{past:{agent,sessionId,cwd}}`
for a Recent row), `agent_recent_get` (`{query?}`), `agent_ask_reply` (`{id, text}`), `agent_reach_plan` /
`agent_reach_install` / `agent_reach_remove` (`{agent}`). Daemon → UI, ASKING window only:
`agent_action_result`, `agent_transcript`, `agent_recent`, `agent_reach_plan`, `agent_reach_result`. BROADCAST:
`agent_action_pending` (carries `origin: 'voice'|'notch'`), `agent_action_resolved`, `agent_ask`,
`agent_ask_resolved`, and `agent_watch_status`, whose payload now has `iterm` (`granted|denied|unknown`) and,
per agent, `capabilities` and (claude/opencode) `reachYuri` (`installed|not_installed|outdated`). The join
snapshot replays pending actions and open asks. A new daemon→UI type needs a `useDaemonSocket` case.

**Awareness / suggestions / lessons messages** (`server.ts`). Daemon → UI: `suggestion {suggestion}` (BROADCAST, and one per pending
card in the join snapshot with its fixed id), `suggestion_resolved {id, action}` (`do` | `do_unavailable` | `not_now` | `expired`),
`lessons_state {lessons}` (join snapshot + every change: active lessons with their score), `playbook_changes {rows}` (join snapshot +
every change: her playbook edits of the last 7 days). UI → daemon: `suggestion_feedback {id, action: 'do'|'show'|'not_now'|'helpful'|'not_helpful'}`,
`delete_lesson {id}`, `undo_playbook_change {versionId}` (refused with `error` when the playbook changed since). "Show me" sends the
existing `agent_focus {sessionKey}` (awareness rows carry the notch row id). There is no awareness paging message: the timeline is read
by her tools (`yuri_what_happened`) and the prompt block only.

**Browser tools** (`BROWSER_TOOLS` in `server.ts`) are the other half of the contract: the daemon
forwards them as `tool_call` and the renderer executes them and replies with `tool_response`. Add a
tool to *both* the set in `server.ts` and the `switch` in `useDaemonSocket.ts handleToolCall`, or
Yuri calls it and never gets an answer.

---

## 5. Build & native-dependency gotchas (these have bitten us)

- **pnpm native builds are gated in `pnpm-workspace.yaml` `allowBuilds:`** (NOT
  `package.json`'s `pnpm.onlyBuiltDependencies`, which pnpm 11 ignores). Built: `better-sqlite3`,
  `electron`, `esbuild`, `@google/genai`, `protobufjs`. **Not** built: `onnxruntime-node: false`
  (its prebuilt napi binaries come in the tarball). Unresolved placeholder values →
  `ERR_PNPM_IGNORED_BUILDS` on install/typecheck.
- **Daemon esbuild externals.** `apps/daemon` bundles to one CJS file and must keep native /
  unbundleable modules external: `better-sqlite3`, `onnxruntime-node`. Forgetting an external → *"No loader is configured for .node files"*.
- **better-sqlite3 + hoisted linker.** With `nodeLinker: hoisted`, the built binary under
  `.pnpm/...` is NOT shared with the hoisted copies. For `node dist/index.cjs` to load it, build
  the copy directly: `cd node_modules/better-sqlite3 && npm run build-release`. tsx/vitest resolve
  the `.pnpm` copy, so dev/tests can pass even when the root copy is unbuilt — don't be fooled.
- **The packaged daemon runs on ELECTRON's Node, not yours.** `src/main/index.ts` starts it with
  `fork(daemonPath)` — no command, so Electron runs it under `ELECTRON_RUN_AS_NODE` and the DMG
  needs no system Node. It follows that its native modules must match **Electron's ABI** (133 on
  Electron 35), not the workspace's system-Node ABI (137 on Node 24). `pnpm package` runs
  `scripts/stage-daemon-deps.mjs` first, which fetches better-sqlite3's *electron* prebuild into
  `resources/daemon-deps/` for `extraResources` to ship as `Resources/daemon/node_modules`.
  Never pass a command name to `fork()` — its first argument is a module path, and
  `fork('node', [path])` fails with `Cannot find module '<cwd>/node'`.
- **A packaged app must be tested from OUTSIDE the repo.** The daemon bundle keeps its externals
  external, so Node resolves them by walking up from `Resources/daemon/dist`. While `Yuri.app`
  sits in `apps/desktop-ui/dist/`, that walk reaches the workspace's `node_modules` and everything
  appears to work; from `/Applications` it dies on `require('better-sqlite3')`. Copy
  `Yuri.app/Contents/Resources/daemon` to `/tmp` and run it there before believing a build.
- **`npmRebuild: false` in the builder config is deliberate.** The staging script already produces
  the right binary, and leaving the rebuild on made `@electron/rebuild` rewrite the `version` field
  of this app's, the daemon's and the root `package.json` to `1.0.0` on every package run.
- **The model cache MUST live outside the bundle** (read-only in an installed `.app`; transformers.js once
  defaulted it into its own `node_modules` and speaker ID never worked packaged). The daemon passes
  `MODEL_CACHE_DIR` (`~/.yuri/models`); the 26 MB ResNet34 is fetched once into `~/.yuri/models/speaker/`
  (pinned commit + sha256, `RESNET34_MODEL`), never bundled.
- **One speaker model: WeSpeaker ResNet34** (since 2026-11-17; WavLM-base-plus-sv, transformers.js and sharp were
  removed — ResNet34 had 0.5% EER vs WavLM's 3.2% on 26 LibriSpeech speakers, 1.4% vs 4.4% on the 13 higher-pitched
  ones, at 26 MB vs 384 MB). Voiceprints are tagged per model (`person_voiceprints.model`, NULL = `wavlm`) and
  `PersonStore.rank(emb, model)` only compares one model's exemplars: old WavLM prints stay in `yuri.db` but never
  match, so after the switch every voice is new once and is re-attached by saying its name (`remember_speaker`
  merges into the existing named person, owner flag kept). The threshold is `engagement.speakerId.matchThreshold`
  (default 0.5, clamped to 0.3–0.75 by `clampSpeakerThreshold`; an old `resnet34Threshold` is read as it; the
  WavLM-scale `knownPersonThreshold`/`sameSpeakerThreshold` are ignored). Calibrate with `speaker-eval` on clips from
  Settings → Keep voice clips. Just under the threshold (`greyZone` 0.15) is unsure, never a new person, and a match
  ≥ threshold + 0.15 teaches from a 2 s clip (continuous-mode clips are 2–2.7 s; 3 s alone meant matches never taught).
  **Settings → Teach Yuri a voice** (`voice-teach.ts`, `VoiceTeach.tsx`): 4–6 prompted 5 s recordings, voice OFF, same
  mic filters as live; `voice_teach_sample {requestId, data, personId?}` → `voice_teach_sample_result {ok, sampleId?, error?,
  score?}` and `voice_teach_finish {requestId, sampleIds, personId | name}` → `voice_teach_result {ok, person?, saved?,
  before?, after?}` (asking window only). Saved as `person_voiceprints.source = 'taught'` (≤ 8; a new session replaces
  them), learned ones trimmed to the cap by agreement with them; conversation learning never evicts a taught one.
  The fbank must match WeSpeaker's training frontend (hamming, CMN, ×32768) —
  sherpa-onnx's defaults differ, so don't "fix" it to match sherpa. **Not CAM++:** both public CAM++ ONNX exports
  scored 27–42% EER on LibriSpeech (sherpa's pipeline included); re-run `speaker-eval` before trying another model,
  and a new model needs its own margins (`SPEAKER_MATCH_DEFAULTS` are on ResNet34's scale).
- **`shouldDrop()` in the staging script is load-bearing and tested.** `cpSync`'s filter runs on
  directories too, so pruning an ancestor silently drops its whole subtree — an earlier regex
  matched `bin/napi-v3/darwin` and shipped an onnxruntime with no binaries at all. The staged set
  comes from walking ROOTS' dependency graph (`better-sqlite3`, `onnxruntime-node`; hand-listing transitive
  deps was whack-a-mole), minus an `EXCLUDE` set — `prebuild-install` (install-time only) and `@types/node`.

---

### First-run setup

`components/setup/SetupGate.tsx` holds the stage until Yuri can work. Only two things block — a
Gemini key and microphone permission; everything else is offered and never gates.

- **Readiness has two halves that nothing else joins.** The key lives in `~/.yuri/config.json`;
  microphone and screen permission belong to the OS. `stores/setup.ts` holds both and `isReady()`
  derives the answer.
- **The key half is read from the file.** Main reads `config.json` directly (`setup-state` IPC),
  so it is known before the daemon is up. Opening the daemon link is free now (only
  `start_session` starts Gemini), and its snapshot's `setup_status` also feeds the store; setup
  verifies/saves keys over that same always-on link — it opens no socket of its own.
- **`hasKey === null` means "not yet known" and counts as ready**, so the gate never flashes over
  a working install. Anything that acts on readiness must wait for it to stop being null, or it
  will fire against a state that has not been determined.
- **The mic prompt belongs to the mic step.** macOS asks once, ever. The link opened at launch
  never touches the microphone; only `connect()` (voice on) starts it — so nothing opens the
  microphone before the step that explains why. Get that order wrong and the user answers a
  prompt with no context and cannot be asked again.
- `sendRawJSON` buffers while the link is CONNECTING, so a message sent the instant the window
  opens is not silently dropped (one sent while it is DOWN is — pages re-request on `link: 'up'`).

### Integrations (connectors)

- **One hub, three consumers.** The hub owns every connection, sign-in, Keychain token, tool mode and
  write approval; each connector is connected once, by the hub. The **voice** model calls it directly
  (`voice-tools.ts`, the fast path). **Claude Code jobs** get the loopback endpoint through a per-run
  `--mcp-config` (`consumers.ts claudeMcpArgs`, consumer `Claude Code`), plus `--permission-prompt-tool
  mcp__yuri__approval_prompt` (no `--permission-prompts host`: it is the default, and older CLIs reject the
  flag): the endpoint's `approval_prompt` (listed for consumer `Claude Code` only) turns each prompt into a
  once-only `yuri-conn-` card (`server.ts askClaudeApproval`, `connectors/claude-approval.ts`; no window →
  deny at once; a target too long to show in full is denied, never cut; other tools show their input as
  JSON; a job that hangs up withdraws its card as `expired`). The job is named by `X-Yuri-Job`, expanded by
  Claude Code from the job's `YURI_JOB_ID` env — a label only, used when it is a running Claude job. **Yuri's opencode** gets it as
  the single `yuri` MCP server in her server's `OPENCODE_CONFIG_CONTENT` (`brain-config.ts`), set once at
  spawn — never per directory, never in the user's `opencode.json`. It carries its OWN bearer (`brainToken`,
  fresh per daemon process): that token alone makes a caller consumer `opencode`, the only consumer whose
  calling session is looked up for a routine grant. The shared bearer (in Claude Code jobs' `--mcp-config`)
  can name itself `Yuri` or `Claude Code` by `X-Yuri-Consumer` but never `opencode` (anything else reads as
  `Claude Code`), so a header claim cannot borrow a live routine's grant. Her
  sessions allow `yuri_*` without opencode's own prompt (`YURI_MCP_ALLOW`, last in every profile), so the
  hub's approval is the only one. The user's own `yuri-notch` Reach entry is `{disabled: true}` inside her
  server, or the tools would appear twice under the always-asking "(yours)" consumer.
- **The calling session comes from `_meta`.** opencode stamps `params._meta["ai.opencode/sessionID"]` on
  every MCP call; the endpoint reads that first and falls back to the plugin's `yuri_session` argument
  stamp (`execute.before`, on `yuri_use_connected_tool` / `yuri_find_connected_tools` only — direct hub
  tools keep the platform's strict schema and rely on `_meta`). `takeSession` strips `yuri_session` and any stray `yuri_grant` before the hub
  sees the arguments; the model only controls arguments, so neither is trusted over `_meta`.
- The legacy Settings MCP servers (`mcp/server-manager.ts`, `mcp:<server>` tools) still run:
  `migrate-mcp.ts` moves them into Integrations once, but an entry it cannot convert stays in Settings.
- **`uv`/`uvx` is a user-installed prerequisite for the Gmail/Calendar connector**: Yuri never
  installs it. Without it on PATH the cards show `not_installed` with a hint. The Google
  server is pinned (`workspace-mcp==2.1.0` in `packages/connectors/src/catalog.ts`) — don't float it.
- Platform tokens live in the Keychain (`KeychainSecretStore`), never in `config.json`, the temp MCP
  dir, or logs. The agent configs written to `yuri-mcp-*` in the OS temp dir hold only the loopback
  endpoint bearer and are removed on exit.
- The hub starts BEFORE the WebSocket server and the thinker warm (her opencode's MCP config is fixed at
  its spawn; a start waits up to 10 s for the endpoint, then goes without it); it never throws — a failed
  start runs Yuri without integrations.
- **Logos are fetched by the daemon, not bundled** (`connectors/logo-cache.ts`): `manifest.logoUrl`, else
  the icon on `manifest.homepage` (apple-touch-icon, icon, `/favicon.ico`), https-only and size/time-capped,
  cached as data URIs in `~/.yuri/connectors/logos/<id>.json` (30 days; misses 1 day) and sent as
  `ConnectorView.logo`. The renderer never loads an outside URL.

### Agent watch (notch Phase 2)

- **`AGENT_WATCH_SKIP=1` is set at daemon start** (`index.ts`) and inherited by every agent Yuri spawns,
  so the user's installed hooks stay silent for HER runs. Her Claude Code jobs also get `ECC_GATEGUARD=off`
  (`consumers.ts claudeJobEnv`): the user's GateGuard hook would block a headless job's first edit before
  her approval card can ask. Her opencode server also gets it explicitly
  (`brain-config.ts`): it reads the user's config dir and so loads their plugins.
- **OpenCode needs no plugin.** `OpencodeWatch` (`notch/opencode-watch.ts`) attaches to the user's own v2
  background service through `Service.discover` (any 2.x) and **never starts it**; it re-discovers every
  10 s while the service is down. It feeds `DaemonAgentWatch`: session rows, `permission.asked` → `aw-`
  cards answered with `session.permission.reply`, forms → agent questions answered with
  `session.form.reply`, plus sends, Recent and transcripts from the API (no SQL). The DB is shared, so
  Yuri's own sessions (`metadata.yuri.owner`, or a parent that is hers) are left out of all of it.
  The OpenCode row reads `built-in` while the service is up, `not_running` without it, and `unsupported`
  ("OpenCode <version> isn't fully supported yet — update Yuri") when a call or event fails to parse; the
  rest of the notch keeps working. Sessions started with `--standalone` are not shown. "Install" became
  **Remove old plugin…**: it deletes only our v1 `agent-notch` plugin file (first line
  `// agent-notch plugin v1`, also in `plugins-v1-disabled/`). Reach Yuri for OpenCode writes v2's shape,
  `mcp.servers["yuri-notch"] = {type:'remote', url, headers}` (no `enabled`; v2 has `disabled`); a v1-era
  `mcp["yuri-notch"]` reads `outdated` and is moved by a reinstall, and remove deletes either.
- **agy named hooks need FLAT lists** for `SessionStart` / `PreInvocation` / `Stop`; the
  `{matcher,hooks}` group form makes agy drop the whole hook. They coexist with `yuri-approvals`
  (only our tagged entries are ever touched). `PreToolUse` is the exception: GROUP form
  `[{matcher:'run_command',hooks:[…]}]`, hook timeout 150 s, bridge wait 145. The agy adapter gives
  session rows plus approval cards for `run_command` only, held up to min(`holdSeconds`, 140) s
  (once/always → `{"decision":"auto_approve"}`, reject → `{"decision":"deny",…}`; release/timeout →
  empty output so agy's own prompt shows). Installs from before it read `outdated` → reinstall.
  When the user set agy ITSELF to auto/turbo (`isAgyAutoMode`: session fields agy puts in the hook body, or its own
  config — e.g. `permissionPreset` `…_TURBO`/`…_AUTO`, `autoExecutionPolicy` `…EAGER`), no card is raised and the hook
  prints nothing, so agy's own policy runs it; Yuri never answers `auto_approve` for it. Fields inside `toolCall`
  (e.g. `SafeToAutoRun`) are set by the model per call and never count.
- **The hook socket path must stay under ~104 bytes** (macOS `sun_path`). Tests use
  `mkdtemp('/tmp/aw-')`, not the OS tmpdir.
- **Voice approval is owner-only**: a fresh (≤ 20 s, `SPEAKER_FRESH_MS`) per-utterance voiceprint match
  against the owner, and never "always" — a permanent grant needs a tap.
- **Tests never run real claude/agy/opencode**: adapters take an injected `run`.

### Talking to the user's agents

- **Every send / start / resume / hand-off is a pending action** (`ActionBroker`) confirmed within 60 s
  (`ACTION_TTL_MS`); resolved ids stay as tombstones (10 min) and are single use. `agent_focus` sends no
  input and is NOT gated.
- **A voice yes counts only from the owner's utterance AFTER the readback** (`ownerUtteranceAt` vs the
  action's `createdAt`; likewise "send anyway" and `answer_agent_question` vs `spokenAt`). Same-turn
  self-confirm is refused ("Say yes after I read it back"); a click always works. Voice proposals show a
  strip in every window; long readbacks speak only the first line and say the rest is in the notch.
- **By voice Yuri only MANAGES the user's sessions** (`agent_action`: `send`, `resume`). `start` and
  `handoff` are notch-only and refused by voice (`NO_VOICE_LAUNCH`): "run an agent to…" is her own
  work → `dispatch_subagent`, never a new tab in the user's terminal.
- **`typeIntoITerm` (off by default) gates sends and launches**, never focus. Targeting is by the
  `ITERM_SESSION_ID` UUID, never "frontmost". `promptState` is `empty|typing|not_agent`: Send anyway
  bypasses only `typing`; `not_agent` (shell, another agent, a permission menu) is refused even with it.
  Sends are ONE line ("Send one line at a time") and an ended session is refused.
- **`openTab` writes to the tab/window it just created**, never `current session of current window`.
  Hand-off text goes through a 0600 temp file; the text starts "Handed off from <Agent> (<folder>):".
  No hand-off to Hermes (no interactive initial-prompt flag).
- **Agents reach Yuri over a stable loopback port** (`connectorAgentPort`, default 4198) with per-agent
  tokens (hashes in `~/.yuri/agent-tokens.json`, 0600); a busy port is logged as an activity error and
  earlier installs need Reach reinstalled. "(yours)" consumers (`Claude Code (yours)`, `OpenCode (yours)`)
  have no Always: every connected-tool call asks. `yuri_ask_user` and `yuri_notify` are capped per agent
  (`ReachLimiter`: 1 open question, 5 asks / 10 min, 10 notifications / 10 min).
- **An agent's question is untrusted quoted data**: voiced one at a time, never mid-turn (pumped on
  `turnComplete`), 5-min cap (`ASK_TIMEOUT_MS`), re-asked if its session was lost.
- **Hermes**: its YAML is never parsed or rewritten. Install appends a marked block (`# >>> agent-notch`)
  only if there is no top-level `hooks:`; otherwise it refuses and shows the lines to paste (plan
  `blocked`). Our command lines are also recognised unmarked; remove without markers throws with the lines
  to delete by hand. Capabilities `approve: false`, `reachYuri: false`; Send always needs "Send anyway"
  (its prompt screen is never `empty`).
- **Claude context is shown as tokens** (`contextTokens` from the newest assistant usage; the window size is
  not in transcripts). **Claude plan limits are only reachable via a status line, which Yuri does not
  install** — the usage strip says "Claude limits aren't available".
- **Recent** (`agent_recent`) lists top-level past sessions per agent (read-only, cached 30 s); past resume
  goes through the same confirm strip with a validated id and absolute cwd.

### The thinker (opencode)

opencode is now **one brain of several** (see "The brain (pluggable)"); everything below describes it. With no `ai.brain`
in `config.json` the router has one choice, opencode from `ai.thinker`, smart tiers off, and every think, roll-up, job,
routine and study is today's opencode path word for word (voice `depth`/`effort` are ignored, R22).

The brain is **Yuri's own pinned opencode v2 server**, separate from anything the user runs. The user's
own `opencode` is still theirs: Yuri never runs or updates it, and only watches their background service
for the notch (Agent watch above).

- **One version constant.** `OPENCODE_VERSION` (`brain/opencode-binary.ts`, `2.2.5`; was 2.1.2 until 2026-11-03, bumped because a 2.2.x run migrated the shared DB to `20261030054400_job`) pins the binary, and
  `@opencode/client` / `@opencode/plugin` are pinned to the same exact version (the v2 API is labelled
  experimental, so client and server must match). After a start, `GET /api/info` must report that
  version or it is `version_mismatch`. **To bump:** change `OPENCODE_VERSION`, the two sha256 values in
  `OPENCODE_ARTIFACTS`, `KNOWN_NEWEST_MIGRATION` (`opencode-runtime.ts`, the newest `migration` id the new
  build writes), and the `@opencode/*` versions in `apps/daemon` and `packages/opencode-plugin`; re-check the
  v2 fixtures (`brain/__fixtures__/v2/`) against the new build.
- **The binary is fetched, not bundled.** v2 has no GitHub release, so it is the npm tarball
  `@opencode/cli-darwin-{arm64,x64}@<version>` (inner `package/bin/opencode`), checked against the pinned
  sha256 and unpacked into `~/.yuri/opencode/<version>/opencode` on first use (`downloading`). x64-baseline
  (no AVX2) Macs are not supported. `OPENCODE_DISABLE_AUTOUPDATE=1` keeps it at the pin.
- **The private server** (`ensureBrainServer`, `brain/opencode-runtime.ts`): `opencode serve --hostname
  127.0.0.1 --port <port>`, spawned detached with cwd = the home dir, on port **4196** (4096 is the user's own
  default; `opencode.port` in `config.json` overrides; a port held by anything not ours moves her to a free
  one, logged). Recorded in `~/.yuri/opencode-brain.json` (0600), password in `opencode-brain.password`, log
  in `~/.yuri/logs/opencode-brain.log`. A daemon restart reuses it only when it is PROVEN ours (alive, or the
  port's listener, carrying our `YURI_OPENCODE_INSTANCE` env marker), that pid is the port's listener,
  `/api/info` reports the pinned version, and its recorded `configHash` (sha256 of `OPENCODE_CONFIG_CONTENT`
  + `OPENCODE_DB`) matches today's — health alone is not proof, and the plugin/MCP bearers are fresh per
  daemon process, so a server left by an unclean exit would get 401s. Otherwise → stopped and restarted on
  its port. Unlike v1 it is **stopped on daemon shutdown**: nobody else uses it. A 503 from `/api/info` means
  "not ready yet" and is polled, not failed. `stopLegacyV1Server` runs first and stops the old v1 shared
  server (`opencode-server.json`) if proven ours, then deletes its files.
- **Shared setup, shared DB.** Its config dir is NOT isolated, so it reads the user's `~/.config/opencode`
  (providers, agents, skills, MCP, plugins). Logins live in opencode's database, so `OPENCODE_DB` points at
  the user's `~/.local/share/opencode/opencode.db`; only `XDG_DATA/STATE/CACHE_HOME` are isolated under
  `~/.yuri/opencode-home/`. `OPENCODE_SERVER_PASSWORD` and `OPENCODE_CONFIG_DIR` are removed from its env.
  Her sessions therefore show in the user's opencode lists (titled `Yuri · …`; finished thinks are
  archived), and the user's saved "always" permissions apply to her work. The user's own plugins and
  skills (e.g. superpowers, ~11k input tokens per think) load into her sessions too — the user's
  choice (ruling 13), not something to filter out.
- **Schema check before every spawn.** 2.1.2 runs silently on a newer schema, so Yuri reads the DB's
  `migration` table read-only first and refuses with `version_mismatch {schema: true}` when its newest id is
  past `KNOWN_NEWEST_MIGRATION` (latched 10 min). It runs again before every new session and job
  (`assertBrainSchema`, a pass cached 30 s): a mismatch then stops her server and refuses new sessions. That
  means the user's opencode is newer than the pin: the fix is a Yuri update (bump above), not a retry.
- **A failed start is retried, not latched forever.** The broken latch expires after 60 s
  (`BROKEN_RETRY_MS`); the next think or job starts again (a first start that failed has no event watcher to
  retry it). The binary download fails instead of hanging: no response in 30 s, no bytes for 60 s, or past
  15 min overall (`downloadTo`). A start that shutdown cut short spawns nothing (or stops what it spawned).
- **The Yuri root sessions — one per folder.** The user's `serve --service` resumes suspended TOP-LEVEL
  sessions, so a top-level Yuri job would run twice. Every session she creates is therefore a child of a
  never-prompted root (`metadata.yuri.kind: 'root'`) — one root PER FOLDER (`ensureRoot(client, directory)`,
  memoized per folder), because a v2 child runs in its PARENT's folder whatever `location` it is created
  with, and `session.move` on a child silently leaves it there (one shared root once put every think, job and
  project study in `~/.yuri/workspace`). Recorded in `~/.yuri/opencode-brain-root.json`
  (`{db, roots: {<folder>: id}}`, 0600, kept across server stops; an old `{rootSessionId}` record is read as
  the think folder's root). A recorded or listed root is reused only if it is still her top-level,
  unarchived root IN that folder; otherwise it is looked up by metadata + folder, else created there.
  Folders are `path.resolve`d, never realpath'd.
- **Her extensions ride `OPENCODE_CONFIG_CONTENT`** (`buildBrainConfig`), layered over the user's config for
  her server only: the `yuri` plugin (`packages/opencode-plugin`, its own `/plugin/*` bearer), the `yuri` MCP,
  a FULL disabled `yuri-notch` entry (`DISABLED_REACH`; 2.1.2 drops a partial `{disabled: true}` as malformed and
  keeps the user's entry), and `YURI_MCP_ALLOW` (merged into every agent's ruleset). After a start, a failed `yuri` plugin
  (`plugin.list`) or a `yuri` MCP that is not connected (`mcp.list`) is reported once in the activity log;
  think and jobs keep running without them. `resolvePluginPath` returns a DIRECTORY (2.1.2 refuses a
  file: "configured plugin path must be a directory", then loads `<dir>/server.js` or `<dir>/index.js`;
  `exports` is not read): `Resources/daemon/opencode-plugin` in the packaged app (staged by
  `scripts/stage-daemon-deps.mjs` `stagePlugin`, shipped by `extraResources`), else the workspace build
  `packages/opencode-plugin/dist`, so build that package before the daemon. The live check is
  `brain/opencode-brain.integration.test.ts` (`YURI_OPENCODE_IT=1`; temp HOME, DB copy, free model only).
- **Auth.** A persistent random `OPENCODE_PASSWORD`, given to the spawned server's env ONLY — never
  `process.env`, argv or a log. `makeBrainClient` (`opencode-client.ts`) sends HTTP Basic, username
  **`opencode`**. The brain keeps the password private (`webAccess()` hands it to the opencode window, which
  pairs through `/auth/connect/<code>` with the Basic login handler as fallback).
- **Own sessions by metadata.** Every session she creates carries `metadata.yuri = {owner: 'yuri', kind:
  'think'|'job'|'routine'|'bootstrap'|'summary', jobId?, routineRunId?, workers?}` and explicit permission rules
  (`permission-profiles.ts`: `readonly` for thinks, `plan` jobs and bootstrap — v2's `plan` agent allows
  shell; `default` for other jobs; `routine-allow` for allow-mode runs), never v2's defaults. `readonly` is
  `* * allow` (v1 parity: MCP and plugin tools ran unasked in v1's default agent and `plan`), then
  edit/write/subagent denied (`routine-allow`: ask), then shell, `external_directory` and `read *.env*` ask,
  then `YURI_MCP_ALLOW` last.
  `isOwnSession` checks the in-memory set, then the metadata, then a parent that is hers. Only her sessions'
  permissions and forms reach her cards; the DB is shared, so "on her server" does not mean "hers".
- **Roll-ups (`summary` sessions).** `summarise()` runs like a think (in the think folder's root, archived
  after) but as kind `summary` on the `summary` profile (`* * deny` only, no `YURI_MCP_ALLOW`), and the
  plugin's `brief` is `''` for that kind, so it sees only the day summaries it is given and can never raise a
  card. Unlike `consult` it throws (unreachable, timeout, error, empty) and is hard-capped at its 90 s.
  `thread/period-roller.ts` calls it after the thinker warms, then hourly: one at a time, only while the
  thinker is `ready` and no think, job or project study runs; newest ready week/month first. Per local day
  (counts in memory): ≤ 3 stored (`ROLLUP_DAILY_CAP`), ≤ 6 calls, failures included
  (`ROLLUP_DAILY_ATTEMPTS`), and 3 failures in a row, any period, stop it until the next day
  (`ROLLUP_FAIL_STREAK`). Week ≤ 450 chars, month ≤ 500, cut at a sentence. Each is an Activity `think`
  entry ("Summarising week 2026-W42"); only the day's FIRST failure is `failed` (a toast), later ones `info`.
  Daemon-side guard in case v2's rule order lets a tool through the deny-only profile: for a `summary`
  session the plugin's `remember`, `note.update`, `notify`, `ask` and `delegate` are refused, `grant.check`
  is `{allow: false}` (plugin-routes.ts; `remember`/`note.update` now carry `sessionID`), and the endpoint
  refuses every `tools/call` from it (`sessionKind`, opencode consumer only).
- **Waiting on runs.** Think and job completion come from `session.execution.*` events, never a blocking
  `session.wait` (a plain fetch dies at undici's 300 s). v2 is silent for 20–40 s before a model's first
  chunk, so a think attempt's 35 s idle cap counts only after its first `session.step.started`; before that
  only the hard deadline applies. A job also re-reads `message.list` every 5 s behind the stream, and a session
  that vanished (the server came back without it) fails the job.
- **A plain `reject` ends the run** (`session.execution.interrupted`): a think or job whose last reply was
  `reject` ends as "You declined, so I stopped.", not as an error. Questions from her own sessions (forms)
  become an on-screen card plus a spoken "it needs you" through the speech gate (§4 Thinker messages).
- **The event stream is supervised.** `event.subscribe()` has no replay or reconnect: `superviseEvents()`
  resubscribes after an error or clean end (re-ensuring the server, 2 s → 30 s backoff), and every
  (re)subscribe reconciles pending permissions and forms (per directory) and runs that ended unseen.
- **Workers only when named.** The plugin's `delegate` tool runs a Claude Code or agy job through the job
  manager, refused unless the session's `metadata.yuri.workers` lists that worker (set only when the user
  named it: the `workers` param plus `namedWorkers(task)`, which matches requests only — "use/have/ask/
  delegate to … Claude Code|agy|Antigravity", "the Claude Code subagent" — not mentions, not a negated ask,
  never a bare "claude"). The plugin brief then says: if the user asked for it, hand that part to
  `yuri_delegate`. Aborting the parent turn cancels the delegated job. A job still running at the wait cap is
  returned as a normal value, not an error, so the model does not start it twice.
- **Open in terminal** (`brain_open_terminal`) runs the pinned binary as `--server <url> -s <session>` in a
  new iTerm tab; the password goes through a 0600 temp file read inside a subshell that `exec`s opencode, so
  neither the command text nor the tab's shell holds it. Not gated by `typeIntoITerm` (it launches her own
  work, it types into nothing of the user's).
- **PATH.** A Finder-launched app inherits `/usr/bin:/bin:/usr/sbin:/sbin`. `installSystemPath()`
  (src/system-path.ts) widens the daemon's OWN `process.env.PATH` at startup, and everything it spawns
  inherits it. That module is the single source for this; it had drifted into three copies.

### The brain (pluggable)

Spec `docs/superpowers/specs/2026-10-25-pluggable-brain-design.md`; spike evidence `…-brain-spikes.md`; every gotcha per agent
in `docs/thinkers/adapter-playbook.md` (read it, and its checklist, before adding an agent). Manual walk:
`docs/TESTING-pluggable-brain.md`. Why it exists: on 2026-10-24 every think failed because opencode's one free model hit its
allowance; the user wants to pick which agent is her brain, with the same behaviour.

- **One router, many brains.** Callers (tool-agent, period roller, job manager, server, endpoint) only see `BrainRouter`;
  `ai.brain` = `{primary, fallbacks ≤ 3, smartTiers}` resolves to `BrainChoice[]` (`brain-choice.ts`; an empty list falls back to
  `[opencode from ai.thinker]`, R11). Thinks and roll-ups walk the list (`BrainUnavailable` or a think's `BrainTimeout` → next
  brain, the Activity trace names each agent tried); jobs, routines and studies run on the FIRST capable brain with no mid-job
  fallback (a job's side effects make a silent re-run unsafe). One think-wide deadline `t0 + max(timeoutMs, 240 s) + 90 s`
  (R21), each attempt gets what is left, and `capMs` is a hard cap every brain must honour. A Claude or agy think attempt runs
  until `min(max(timeoutMs, 240 s), capMs)` (R38, parity with opencode's running-attempt cap; agy's `--print-timeout` is that).
  A think cancelled from the UI ends `cancelled` with no fallback; the attempt it cut short is still booked, once, when it
  settles (≤ 30 s grace, then earlier attempts are booked and a later settle books its own row).
- **Capabilities, not assumptions.** `BrainCapabilities` = `toolFreeRuns · approvals ('cards'|'shell-only'|'none') · yuriTools ·
  chooseSessionId · reportsCost · persistsAlways · enforcedReadonly · auditedEdits`. A roll-up needs `toolFreeRuns` (agy has
  none → skipped with "no tool-free mode", next brain summarises); a job or a routine in allow mode needs `approvals !== 'none'`
  (agy without its approval hook is skipped, never run unguarded). **Read-only work in the user's folder** — a project study
  (`bootstrap`), a readonly routine run, and a job on the `readonly` profile or the `plan` agent (`job-readonly`) — needs
  `enforcedReadonly`; **an allow-mode routine** also needs `auditedEdits` (R39). opencode and Claude have both; agy has neither,
  so it is skipped for all four ("can't keep a read-only run from editing your files" / "its edits can't be recorded for your
  review", one Activity note each) and keeps thinks (its own temp workspace) and default-profile jobs. Why: agy's `--mode plan`
  is not proven to block edits (`init.permission_mode` reads `request-review` whatever `--mode` says, and `write_to_file`/
  `replace_file_content` stay in its tool list), and `accept-edits` edits never pass Yuri's grant, so they would never reach
  the run's "Changes Yuri approved automatically" record. If no configured brain can do the work, opencode is added as the
  implicit last resort whatever its state (a failed opencode then fails the work with today's error); `runJob` and
  `statusFor` pass over a configured brain whose status is `failed`. Cards show `canAlways: false` when `persistsAlways` is false.
- **The user's own agent settings apply to her runs**, as the user's saved opencode "always" rules do: Claude runs load the
  user's `~/.claude/settings.json` (its `permissions.allow`, hooks and MCP servers) next to Yuri's `--settings`, and agy runs
  load the user's agy settings and allow rules. So an allow rule there (e.g. `Bash(git status)` or an agy command allow) lets
  that tool run in her runs **without a card**, shell included (a routine grant never auto-approves shell, but the user's own
  rule can) — the user's choice, not something Yuri filters. Roll-ups are the exception: `--tools "" --strict-mcp-config`.
- **Tiers and effort.** Every choice has fast/deep (required) and max (optional; `max: null` = none, runs as deep, for every
  agent) models, each with a reasoning effort (`default|low|medium|high|xhigh|max`). Defaults: Claude haiku/low · sonnet/default ·
  opus/high; agy `gemini-3.8-flash-low` · `gemini-3.8-flash-high` · `claude-opus-4-6-thinking` (agy never gets `--effort`: the
  model id carries it, R5, and an effort set on an agy tier is ignored with ONE Activity note per agent/model/effort, R23);
  opencode's effort is the model variant, set at session create (R9). Chosen once in the router, no model call (§6): the voice
  model's `depth` (`quick|deep|max`) wins, else `thinkTier` (short and no deep signal → fast, unsure → deep); roll-ups → fast,
  studies/jobs/routines → deep; a job reaches max by `depth: 'max'` or a heavy-coding signal in one of the user's project
  folders; **a think reaches max only by explicit `depth: 'max'`**. A quick think that fails is retried once on deep before
  another agent; an unavailable max steps down to deep on the same brain. Max runs pass the same over-budget gate.
- **Safety invariants, as enforced** (each has a test; do not weaken one without the playbook's rule for it):
  - A Claude run's bearer lives ONLY in the child env (`YURI_BRAIN_TOKEN`, expanded in `--mcp-config` headers, R24); never in a
    file, argv or log. agy's thinks keep it in their per-run 0700 workspace file, removed at the run's end. Roll-ups get no token.
    One bearer per run, revoked at run end (an early answer under R32 ends the bearer, run files, cards and questions at the
    answer, not at process exit); a model-supplied `yuri_session`/`yuri_grant`/`sessionID` argument is overwritten, never trusted.
  - The prompt follows `--` as the last Claude argv entries (`-p` is boolean in 2.1.310: a leading `-` would otherwise be an
    option, R29); agy's `-p` value never starts with `-` (a `Task:\n` prefix) and model/conversation/session ids are validated
    before they enter argv (a bad model id is `BrainUnavailable(…, modelUnavailable)`).
  - Claude absolute-path rules use the `//` form (`Read(//abs/**)`; one slash is project-relative and silently matches nothing,
    R30); readonly and routine profiles deny Read/Grep/Glob on `~/.yuri/brain-runs/**` (other runs' run files live there).
  - "Always" is **exact-only** (R31): persisted to Yuri's own `--settings` file only for a Bash command with none of
    the characters `* ? [ ] { } ( ) $` or a backtick, no edge whitespace, one line, ≤ 300 chars, or an absolute Edit/Write path with no glob characters;
    anything else is answered once, and a failed save says so once in Activity. An MCP tool is never persisted: a rule can
    only name the whole tool (every future call with any arguments), so "Always" on one is answered once. The `--settings` file must exist
    (`ensureClaudeSettings`: Claude exits before `init` otherwise). Never the user's `~/.claude/settings.json`.
  - agy approvals fail closed (`agyBrainApprove`): an unknown/ended/non-agy run, a tool that is not `run_command`, an unreadable
    body or an unknown folder-like arg is denied with no card; the card shows the command plus its own `Cwd` when it differs; the
    session comes only from agy's stream (the shared bearer's body `conversationId` is never trusted); timing: card 120 s <
    bridge 145 s < hook 150 s. Exit code never means success (agy soft-denies with 0): read `result.status`, tool steps, stderr.
  - A think has no folder: Claude thinks run in `~/.yuri/workspace`; agy thinks in a Yuri-owned 0700 temp workspace under
    `BRAIN_RUNS_DIR` holding `.agents/mcp_config.json` (server `yuri-brain`) and `.agents/hooks.json` (a Node hook run by
    `ELECTRON_RUN_AS_NODE=1 <execPath>`) that auto-approves ONLY `call_mcp_tool` for `yuri-brain`, denies edit / sub-agent /
    non-`run_command` shell tools and **denies read/list/search tools whose path is the runs dir, inside it outside the run's own
    workspace, or any ancestor of it** (file:// decoded, case-insensitive, any throw denies). Never write `.agents/` into a user
    folder; a think session reports no directory and has no "Open in terminal" (RA5).
  - Shell and sub-agents ask on screen even in a routine grant (R27/R28: Claude `Bash BashOutput KillShell KillBash` and
    `Agent`/`Task`; agy `run_command send_command_input notebook_execution` and its four sub-agent tools). A grant is looked up
    only for a `routine` run whose id matches the grant's (R25); a session id already bound to another live run is refused (R26).
  - A plain reject ends the run (Claude: deny then SIGINT, think → "You declined…", job → `JobDeclined`; agy: SIGINT).
  - Spawn hygiene: `detached`, kill the process GROUP, always `.on('error')`, `AGENT_WATCH_SKIP=1` inherited, `ECC_GATEGUARD=off`
    for Claude, child env stripped of every `YURI_*`/`GEMINI_*` key and `GOOGLE_API_KEY` for every brain, except the run's own
    vars, so no agent can use her Gemini key (R37). A Claude run ends at `result`, not at
    process exit (SIGTERM +5 s); a think idle cap counts from the first assistant event and is suspended while a card or question
    waits (R33); a think answers on the final top-level text 5 s after it if `result` is late and books the usage late through
    `onSpend` (R32, never double-booked); jobs wait ≤ 180 s for `result`.
  - Shutdown: no new spawn once `stopping` ("Yuri is shutting down"); every tracked process group (including runs lingering after
    their answer) gets SIGTERM, ≤ 6 s to exit, then SIGKILL (R33/RA7). At startup `sweep()` marks runs the last process left
    `running` as interrupted and removes leftover `run-*`/`agy-*` dirs under `~/.yuri/brain-runs` (their cards died with the process).
  - Summaries run with no tools (Claude `--tools "" --strict-mcp-config`, init lists `[]`) and the endpoint refuses every call from
    a `summary` run; agy has no tool-free mode, so it never summarises.
  - Spend is booked once per run (failed runs with a `result` too); cost is the CLI's own estimate, agy reports tokens only
    (never invent cost). A project study on a CLI brain books as `brain-job` (like her other CLI-brain jobs, R35); on opencode
    it stays `job`. No new `generateContent` call anywhere (§6).
- **What is per-brain.** Claude: `--session-id` chosen by Yuri (so `onSession` fires before spawn), resume rebuilds the full argv and
  prepends the brief to the prompt (`--append-system-prompt-file` is ignored on `--resume`), Yuri's tools over MCP
  (`--mcp-config`), approvals via `--permission-prompt-tool mcp__yuri__approval_prompt`. agy: conversation id captured from the
  stream, `--print-timeout` as the hard cap, brief prepended to the prompt, Yuri's tools only in a think (jobs/routines/studies
  in the user's folder get none), approvals via the user's `yuri-approvals` PreToolUse hook (`approvals: 'shell-only'`, `'none'`
  when not installed; Settings offers the install); minimum agy 1.4.7. Both: status = cached `--version` (ENOENT → "isn't
  installed"); a not-logged-in result latches `failed` until Refresh or a recheck.
- **Live progress** is built from each brain's own stream (no model call) into `BrainProgress` (§4); log lines are user-safe.
- **Adding an agent (Codex, …):** follow the checklist at the top of `docs/thinkers/adapter-playbook.md`: add the id to
  `BRAIN_IDS`/`BRAIN_DEFAULTS`, implement `Brain` with honest capabilities, register it in `cli-brains.ts`, give it its own
  card and question id prefixes, and add a live opt-in test (`YURI_<AGENT>_IT=1`) plus its walk in `docs/TESTING-pluggable-brain.md`.
- **Live tests are opt-in:** `YURI_CLAUDE_IT=1` / `YURI_AGY_IT=1` (real binaries, cheapest models; run with
  `AGENT_WATCH_SKIP=1 ECC_GATEGUARD=off`). Unit tests inject `spawn`; none runs a real agent. Several fixtures are synthetic
  (see the playbook); re-record from a live run when one drifts.

### Specialists

User- or Yuri-made roles on top of an agent (`opencode` | `claude` | `agy`): name, "good at" line, instructions, model + effort,
permission level (`readonly` | `ask` | `edits`), folders, connectors, skills. Spec `docs/superpowers/specs/2026-10-29-specialists-team-design.md`,
plans `docs/superpowers/plans/2026-10-29-specialists-foundation.md` and `…/2026-10-30-specialists-judgment.md`; manual walk `docs/TESTING-specialists.md`.

- **A specialist run is a router job, pinned.** `dispatch(..., { specialist })` always takes `dispatchViaSdk` (whatever `agent` says),
  and `runJob` uses exactly the specialist's brain, model and effort: no `ai.brain` walk, no tiers, no opencode last resort, no
  max→deep step-down. A `failed` brain or a missing capability (`readonly` needs `enforcedReadonly`; anything else needs approvals)
  is refused BEFORE `tasks.begin` with "The <name> runs on <Agent>, which …". The role block (`## Your role: <name>`) goes first in
  the prompt. `ask` and `edits` run on the `routine-allow` profile, never `default` (on opencode `default` lets edits, shell and
  sub-agents run unasked); with no grant bound, every ask is a card.
- **Time limits and stalls** (`brain/brain-router.ts runJob`): the specialist's `timeLimitMin` (15/30/60, default 60) is the run's
  hard cap. A run whose model sends NOTHING for `ROUTINE_STALL_MS` (3 min) after its session starts is stopped and retried once
  on the same model with what is left of the cap; a second silence fails it "stopped: the model sent nothing in 3 min" (a specialist
  counts as working once its model starts a step, so a deep model reasoning quietly is left alone). Then `SPECIALIST_IDLE_MS`
  (10 min) with no new step stops it, except while it waits on the user or is inside one tool. Continuing a past specialist job
  (`continueJob`) resumes under that specialist as it is now, or is refused (gone, off, on another agent, folder no longer its own).
- **Judgment order:** hard lines (list in `specialists/hard-lines.ts`) → shell not judgeable → sub-agents → `edits` folder grant → user verdict rules, defaults, project scripts → caps 20/run and 60/day → tool-free `Brain.judge` on primary `ai.brain` (agy skipped); uncertainty fails closed to the user. Decisions and policy tables retain 90 days; verdicts are unavailable on hard-line rows. `judge` spend is “Yuri's judgment.” A Yuri deny never ends a run; only its first deny is spoken. Opencode grant-check carries only allow/no, so a Yuri deny falls back to a user card.
- **Judgment details** (review 2026-10-31; each has a test): tool kinds come from EXACT tool names (`hard-lines.ts` sets), never
  substrings; an outside MCP tool (`mcp__<server>__…`) is a connector and a write unless its own name starts with a read verb;
  `WebFetch`/`WebSearch` are hard lines; every path of a multi-path request is checked. No allow rule (shipped or the user's)
  covers the writing forms of read-only commands (`unsafeDefault` in `rules.ts`: redirects, `rg --pre`, `find -fprint`/`-exec`,
  `git --output`, `git branch` beyond listing); read-only specialists get no free project scripts and their Claude sandbox writes
  nowhere but the run dir. Specialist cards never offer or save "Always" (it would skip judgment next run). Yuri needs a
  `specialist_rights` yes to widen a specialist (new folders/agent on `edits`, new connectors at any level). A verdict is one per
  decision, replaces an older rule on the same pattern, and is refused when its rule would be too broad (`verdictPattern`). The
  judge gets 30 s, 60 s on opencode (its first chunk takes 20–40 s).
- **Rules (Team → Rules)** — every rule is in one system: hard lines (`HARD_LINE_SUMMARY`, display only, locked: no rule or
  switch changes them), shipped defaults (`DEFAULT_RULES`, each switchable off by key `default:<kind>:<pattern>`, kv
  `specialist_defaults_off`), and the user's rows in `specialist_policy` (from a verdict or typed by hand, `source`
  `user_verdict`/`user_edit`; `specialist_id` NULL = every specialist). Kinds: shell (one simple command), edit/read (an
  absolute folder, never `/` or home), connector/other (a tool name, trailing `*` = prefix), and `guidance` — plain text that is
  never matched, only placed in the judge prompt ABOVE the untrusted-data line for that specialist's runs. The user's rules
  outrank defaults; hard lines run before both. Project-script allows (`projectScriptRules`) stay per folder and are not listed.
- **Shell:** Yuri may judge shell only on Claude specialist runs, which use `brain/claude/sandbox.ts`; `autoAllowBashIfSandboxed: false` keeps Claude from bypassing Yuri's judgment. Opencode and agy shell stays the user's. This relies on the live spike `docs/superpowers/specs/2026-10-30-specialists-sandbox-spike.md`; rerun it when Claude Code is bumped.
- **Policy and imports:** import supports both agent formats, reports duplicates, copies source with SHA-256, and keeps dismissed paths in kv. `specialists/handback.ts` reviews final reports; flagged reports show `flagged`. A run ending with a hard-line card pending ends `blocked`. R27/R28 (“shell and sub-agents ask on screen”) changes apply to SPECIALIST runs only; routine runs are unchanged.
- **Folders:** a requested folder must be inside the specialist's folders (else refused with a reason, never moved); none
  requested → its first folder, or `~/.yuri/workspace` when it has none.
- **How Yuri picks:** a `SPECIALISTS` block (≤ 10 names + one instruction line) next to `agentsContext`, re-sent mid-session on
  every change with the `replaces what you were told` pattern. `dispatch_subagent.specialist` is a free STRING (Live tool enums are
  fixed at setup); the daemon resolves it, and a name the user asked for in the task (`namedInTask`) wins over the model's choice.
  Specialists are exempt from the `namedWorkers` gate; raw `claude`/`agy` workers are not.
- **Her thinker:** `yuri_delegate {specialist}` dispatches and returns at once (not `dispatchAndWait`); the run outlives the think.
  Refused from summary sessions and from any specialist run (a specialist never delegates).
- **Yuri manages the roster** (`create_specialist`/`update_specialist`/`retire_specialist`, and `yuri_specialist_*` for her
  thinker): default level read-only; raising to `edits` needs the `specialist_rights` yes (no / timeout / no window → stays as
  it was); null/""/{} patch fields are ignored; retire disables, never deletes. Every change is a `specialist_versions` row,
  an Activity entry and a "Changed by Yuri · Undo" line for 7 days.
- **Connectors:** the endpoint hides and refuses hub tools outside a specialist run's `connectors` ("This specialist isn't allowed
  to use <id>"); `yuri_*` tools stay. CLI runs are resolved from the run registry, opencode runs from session metadata; a deleted
  specialist resolves to no connectors (fails closed).
- **Bookkeeping:** `work_log` gained `brain`, `model`, `specialist_id` (written for every router job; `work_log.agent` stays
  `opencode` for router jobs, so read `brain`); `spend_entries.specialist_id`. History joins them on `ref_id`.
- **Satellites** (`components/shell/Satellites.tsx`) read `--orb-live-*` each frame (rAF, stopped when hidden — the hidden branch
  must not reschedule, or each re-show stacks a loop); ≤ 6 dots + `+N`, unfinished work only, static while she speaks or under
  reduced motion; satellites draw inside their own loop (positions every frame, mini orbs at most 30 fps on a clock, once per
  change under reduced motion).
- **Colour:** 8-entry palette in shared-types, mirrored in the renderer (change both); auto-assigned least-used at create/import; NULL column reads `colorForId`; changeable in the form.
- **Orbs:** every run is a small orb of Yuri's renderer (`OrbFrame.hue` overrides colour, the shape still shows state: ribbons working, pulse needs-you, sphere otherwise); her non-specialist runs draw in her own colours; all mini orbs share one visibility-aware 30fps ticker; reduced motion draws one still.
- **Drawer:** satellite, In motion and Team → Live node clicks all open the one `RunDrawer` over the right column (Live highlights the node while its drawer is open); "Edit specialist" goes through `requestEdit` (no DOM clicking). Its transcript is `BrainProgress.log`: tool lines, plus "Thinking…"/"Writing the reply…" on opencode, "Waiting for <model> to reply · <elapsed>" while empty, and the stage leaves `waiting_*` as soon as the user answers (`permission.replied`/`form.*`).
- **Groups:** Yuri is the orchestrator (a specialist still cannot call another: `plugin-routes.ts` refuses it); `dispatch_subagent` `group` holds each member's end announcement in `jobGroups` until all are back, then one combined announcement (≤ 6 per group); in a group the explicit `specialist` beats a name found in the task text, outside a group the name in the task still wins. A label joins an existing group only within `GROUP_JOIN_WINDOW_MS` (3 min) of its start, so a later request reusing "review" gets its own group; a cancelled member counts as back with a "was cancelled" part.

### Routines

Scheduled/one-off jobs (`routines/*`), created by voice (`create_routine`) or the Routines page.

- **A run is an opencode job** via the job manager (`origin: 'routine'`), on the `readonly` profile by
  default (`routine-allow` in allow mode; `routineJobOptions`). At most 2 run at once (rest queue FIFO);
  each is capped at 10 minutes, with a watchdog behind the cap. A run whose model sends nothing — no tool call, no text — for
  `ROUTINE_STALL_MS` (3 min) after its session starts is stopped and retried once on the same model with the time left (on
  2026-10-31 a provider stalled the morning brief for its whole 10 min); a second silence, or < 2 min left, fails it "stopped:
  the model sent nothing in 3 min". No new `generateContent` calls anywhere in this feature (§6).
- **Allow mode (`allowChanges`)** = a per-run grant bound to the run's **session id**
  (`grants.bindSession` as the job creates its session; Yuri knows the id because she created it). No
  token is in any prompt. Two places consult it: the plugin's permission `evaluate` hook asks
  `/plugin/grant.check` (`plugin-routes.ts`), which raises EVERY `ask` of that session to `allow` except
  `subagent` (v2 subagents run with their own permissions, so a child is never bound to the grant) and
  `shell` (a command inherits her server's env — its password and the endpoint tokens — so an unattended
  one could answer her cards itself; shell always asks on screen), and a deny is never lifted; and a connector write from that session (session from `_meta`, see Integrations)
  is auto-approved by the hub. Only once, never `always`; logged as `auto-approved` with `refId` = the run
  id (not "done"); revoked on every terminal state. Anything else asks on screen. Each auto-approval is
  also recorded on the grant, and the runner appends "## Changes Yuri approved automatically" to the run's
  details (failed runs too) — the record never rests on the agent's own "Changes made". A stray
  `yuri_grant` argument is still stripped (endpoint, hub) and grant-shaped text redacted from job output
  (`job-progress.ts`), in case an older session replays one.
- **Turning allow mode on BY VOICE needs an on-screen yes** (`approvalNeeded` →
  `routine_allow_changes`): `create_routine` with `allowChanges: true`, `update_routine` flipping it
  on, or rewriting the instruction of a routine that already has it. Rejected/timeout/no window →
  the tool fails and nothing is saved; "Always" is never remembered for it (`once`). Something read
  aloud (an email, a page) must not be able to set up an unattended writer. The Routines form's
  toggle is an explicit click and does not ask.
- **`update_routine` treats `null`, `""` and `{}` as not given** (Gemini fills unused fields);
  only a real boolean changes `allowChanges`, so `null` never turns allow mode off.
- **`runNow` is refused until the runner has started** (routines start after connectors settle);
  otherwise start()'s interrupted-run sweep would fail the fresh run.
- **The system time zone is never stored** — every computation reads the Mac's current zone.
- **Catch-up** (`schedule.ts`/`runner.ts`): `once` fires late; `daily`/`weekly` catch up once, only
  for a slot still today (also after a multi-day gap — in-between days get one `skipped` entry);
  `every` collapses missed slots. A paused routine never catches up what it slept through.
- **Delivery** (`delivery.ts`): in the gated modes and for typed text, `next_greeting` notes are
  taken once per addressed turn, BEFORE the turn is handled (`takeRoutineNote`: before
  `activityStart`, or in front of the typed text), and marked delivered at hand-out. **Continuous
  mode never injects on the utterance** (it races Gemini's own turn detection): the user's speech
  only arms `ContinuousGreetingHandoff` (`greeting-handoff.ts`) — from the turn's first
  `inputTranscription` (`onUserSpeech`) and from the utterance BEFORE the self-echo guard (her reply
  has usually begun by the time the utterance arrives, so the guard would drop it). After her
  answer's `turnComplete` — or at a 4 s re-check, repeated while she is still speaking, so a lost
  `turnComplete` cannot strand it — it plans a `proactive` note and `speechGate.submit`s it with a `claim`;
  the runs are marked spoken (`commitGreeting`) and the cards broadcast only when the gate really
  sends it — a note dropped with the session stays undelivered, and one already taken by a typed
  turn is skipped. Newest run per routine; ≤ 3 spoken combined (rest "on the dashboard"); older
  runs are superseded, daily/weekly past their next slot are stale. `now` speaks after the current
  sentence + notifies; `quiet` only logs.
- **`save_memory` refuses schedule+request notes** (`memory-guard.ts`: a timed phrase AND an ask);
  plain habits/preferences that merely mention a time still save.

### Ambient awareness, suggestions and lessons

Spec `docs/superpowers/specs/2026-11-02-agi-loops-design.md`, research `…-agi-loops-market-research.md`, plan + ledger
`docs/superpowers/plans/2026-11-02-agi-loops.md`.

- **Local only, frames never stored.** Rows live in `awareness_events` (30 d). The focus watcher is free (osascript, async, 10 s,
  deduped; `mutedApps` checked before the dedupe). A browser's tab URL is asked ONLY when `awareness.urls` is on (off by default — an
  address can carry an id, and the lookup raises macOS's Automation prompt), of Safari / Chrome / Arc only, by literal name, only for a
  row being written, query and fragment stripped. Settings → Awareness sets `enabled` and `urls` through `update_settings`
  (`settings_config.awareness`); a change restarts the watcher and suggestions at once. Agent rows are notable transitions only (`agent-forward.ts`), never an
  approval's arguments or a question's text; her own runs (`source: 'yuri'`) are never forwarded.
- **The screen sampler is OFF by default** (`awareness.screen.enabled`): each sample is one call on the text pool memory extraction
  and compaction need (§6). When on: ≤ 8/day, ≥ 30 min apart, 429 latches until tomorrow (kv `awareness_quota_day`), 503 retries
  1/5/15 min. Frames only arrive while the Dashboard shares the screen.
- **"Around you"** (last ~90 min, 1,500 chars) sits after CONVERSATION SO FAR in the voice prompt (built at session start) and in
  THINK briefs only. **"What I've learned"** (1,200 chars, top lessons, implicit ones left out) follows it and goes into every brief
  but a roll-up's. Both are framed as observed data / notes, never permissions.
- **Suggestions never act.** Gate (`gateSuggestion`): 3/day (kv `suggestions:<day>`), 60 min cooldown per detector+session key,
  never mid-turn or while a brain task runs, quiet hours speak nothing (the card still lands), a detector whose lesson has two net
  "not helpful"s is muted. Do it = the user's typed yes through `handleUserText` (voice session needed); every step asks as usual.
  Detectors are pure and stateless; `focus-churn` ships off.
- **Lessons:** spoken ones come from the extraction call that already runs (optional `lessons` field, ≤ 5/run — zero new calls);
  implicit ones are each detector's bookkeeping. Scores are counters + decay; a model never scores. The weekly consolidator
  (`brain.judge`, tool-free, ≤ 1/ISO week, after the roll-up tick) may only merge duplicates (code supersedes known ids) and offer one
  new playbook section, always on a card.
- **Self-edits:** `yuri_self_edit` touches `~/.yuri/playbook.md` only, one `## section` at a time; a new section is written at once
  (versioned in `playbook_versions`, Undo in Settings), a rewrite needs a `self_change` yes; no headings inside content, no whole-file
  rewrite; the whole file is capped at 8,000 chars. Undo restores the whole file only if it still equals that change's result.
  `yuri_learn` / `yuri_self_edit` work ONLY from her own thinks (`isThink`): jobs, routines, roll-ups and specialist runs read
  untrusted content and are refused. `yuri_learn` lessons are source `yuri`, never shown as the user's words. "Do it" reaches her as a
  `[System]` note through the speech gate, never a typed user turn; agent evidence is one line with no double quotes.
  `awareness.enabled: false` stops every producer and `yuri_what_happened`; specialist runs never get the timeline.

## 6. Gemini quota — the dominant operational constraint

Free tier = **20 `generateContent` requests/day per model**. The codebase already mitigates,
and you must not regress these:
- **Model split**: wake-word (`wakeModel`), classifier (`engagement.classifierModel`), and
  memory (`memoryModel`) use **distinct** models → separate daily buckets. Don't collapse them
  back to one model.
- **Fast path**: `handleUtterance` responds without any Gemini call when already engaged with
  the same speaker. Keep cheap follow-ups off the API.
- **Circuit breaker**: `cheapModelCoolingDown` / `noteQuotaError()` — on a 429, pause
  wake-word/classifier calls for the suggested cooldown. New cheap-model call sites should
  respect the cooldown.
- **Fail-open**: when the classifier errors, treat the utterance as addressed (respond) rather
  than dropping it — never let an API failure make Yuri mute.
- **No retrying daily quota**: `withRetry` (extract-memory) retries 503 only, not 429/per-day.
- **Day compaction is metered** (`thread/day-compactor.ts`): ≤ 1 text-model call per day, capped at 5/day
  across all reasons (`COMPACTION_DAILY_CAP`), skipped while the text pool cools down. A daily-quota 429
  latches it off until the next local day (kv `compaction_quota_day`); a 503 is retried at 1/5/15 min.
  Session-end extraction goes first. Days with no dialogue are archived with no call.

The Live voice model (`gemini-3.1-flash-live-preview`) and embeddings (`gemini-embedding-001`)
are separate buckets from the cheap flash models.

---

## 7. Error surfacing

User-visible failures go through the **activity log** as `{kind:'error', status:'failed'}`
(`activityLog.record(...)`), which streams to the UI and is shown both in the **Activity Log
modal** and as an **`ErrorToaster`** toast in the main window. Surface new operational failures
there (quota, MCP, model load), de-duped so you don't spam (e.g. once per cooldown). Don't bury
a real failure in `console.error` alone.

---

## 8. Engagement / speaker invariants (don't break these)

- Gemini Live `automaticActivityDetection` stays **disabled**; turns are gated manually with
  `activityStart`/`activityEnd`. Loose audio/video sent outside an activity window may be dropped.
  The ONE exception is the opt-in `gateMode: 'continuous'` (`isContinuousGate`): the session is
  opened with detection ON, the renderer streams raw `audio`, and the daemon must never send
  `activityStart`/`activityEnd` (Gemini rejects them). The mode is fixed per session, so changing it
  reconnects. Utterances still flow in that mode, for speaker ID and the do-not-disturb wake only.
- **Barge-in is gated on the output route.** The renderer lifts its half-duplex mic hold only when
  `bargeIn` allows it (default `'auto'` = headphones detected): through speakers her own voice
  reaches the mic and she would cut herself off. `user_interrupted` → daemon `bargeInHold` drops
  the rest of the cut turn and lets the next utterance past the self-echo guard (`barge-in.ts`).
- The **current screen frame** (`lastVideoFrame`) is re-attached inside the addressed-turn
  activity window so Yuri answers about what's on screen. Don't remove that without another way
  to bind screen context to the turn.
- Speaker name persistence is the `remember_speaker` tool → `personStore.setName` (a DB write,
  no LLM). Recognition depends on the voiceprint model loading; degrade gracefully (treat as the
  primary user) when it can't.
- Voice embeddings/centroids reuse `cosineSim`/`blobToVec`/`vecToBlob` from memory-engine — use
  these, don't hand-roll vector math.
- **Both windows hold their own socket, always.** The daemon is built for it: `clients` is a set,
  state is broadcast to all of them, and a joining window gets a full snapshot. The single Live
  session is started by `start_session` (the first window to turn voice on) and ended by
  `stop_session` or the last voice window's socket closing — a data-only window closing never ends
  it (`voiceClients`, `session-owners.ts`). Don't reintroduce an "owner" window that alone
  connects — the other one then sees almost nothing *and* has its outgoing messages silently
  dropped. `useSharedSession` syncs voice **intent** (connect/disconnect), never state or links.
- **Exactly one window is `primary`.** The daemon follows window focus (`claim_session`) and tells
  each window its role (`session_role`). Primary alone plays her voice, feeds the mic, and
  **executes** browser tools — `tool_call` is broadcast so both activity feeds agree, so anything
  with a side effect must be gated on `isPrimary` or it runs twice. Display-only tools go in
  `DISPLAY_ONLY_TOOLS` and are applied in every window.
- **Cross-window channels come from `lib/bus.ts`.** Never create a `BroadcastChannel` in a
  component and close it in a `[]`-deps cleanup: StrictMode's double-mount closes it and nothing
  recreates it (creation happens during render), so the feature dies silently in dev only.
- **Mute is cross-window.** Mute goes through `lib/mute.ts` (`setMicMutedShared`), never
  `useAudioStore.setMicMuted` directly, or one window shows muted while the other keeps sending
  her audio. Muting stops the mic, so she cannot hear "unmute": the on-screen button (top strip +
  tray) is the only way back, and `set_mute`'s tool description tells her to say so before muting.

---

## 9. Data, migrations, and persistence

- SQLite lives at `~/.yuri/yuri.db` (WAL). `db.ts migrate()` is idempotent
  (`CREATE TABLE IF NOT EXISTS`) and uses `addColumnIfMissing()` for new columns on existing
  tables — follow that pattern; never assume a fresh DB.
- Stores are **synchronous** (better-sqlite3) and take embeddings/data from callers — keep them
  free of network/model deps (the embedder/voiceprint is computed by the caller).
- **One continuous conversation.** All messages live in the single `main` conversation. `messages` has `day`
  (local day key) and `archived`: archived = no longer fed to the live prompt, still searchable, never
  deleted. kv `memory_extracted_until` is the extraction watermark: advanced per 200-message window
  (oldest first, ≤ 3 windows per run), held on 503/quota, and skipped after 3 generic failures at the same
  watermark. `session_summaries` hold per-window summaries; `day_summaries` (source `compaction` |
  `migrated`) hold one summary per past day. The old per-conversation history is merged once, guarded by
  kv `thread_migrated`. Compaction never touches memories created after the day ended. Memory updates
  (complete/update/drop) come ONLY from the newest compactable day, and not even then if a later day
  already has a compaction summary — a backlog day sees a stale memory and would undo newer changes;
  it gets its summary and archive only. `state.md` is likewise rewritten only for the newest compactable
  day and only if the note predates that day's end. The CONVERSATION SO FAR block is bounded by 8,000
  chars of summaries + 40,000 raw (`brain/conversation-budget.ts`). Once `period_summaries` holds week
  (ISO `2026-W42`) / month (`2026-09`) roll-ups, the 8,000 is split into a daily (2,000), weekly (2,000)
  and monthly (4,000) share (`thread/summary-coverage.ts`): newest older days as day lines (daily share,
  a week at a time), then `- Week of Oct 12–18:` lines back to a month start, then `- September 2026:`
  lines, the rest of the budget spent together and the month start picked to reach furthest back. A period
  line is used only where it is cheaper than the lines it replaces, so rows never cover fewer days than the
  day-only block. Every day is covered at most once (a week is never split between its days and its own
  line; at the switch to month lines a month-straddling week's newer part is day lines); the one overlap
  allowed is a week or month that ended yesterday, which is also shown word for word. With no usable rows
  the block is byte-identical to the day-only one. With a summary every day and roll-ups at their 450/500
  targets, reach runs from ~2.3 months (late in a week: its unended days are day lines) to 13+, median
  ~8.5. Day summaries are read back at most 500 days (`SUMMARY_HORIZON_DAYS`). Overheard speech
  (`capturePassive`, `meta.passive`) is kept and searchable by recall, but never replayed in that block
  and not counted in `dayStats().dialogueChars` (so it cannot force yesterday's early compaction).
- **`period_summaries`** (`period-store.ts`): one row per rolled week (`2026-W42`) or month (`2026-09`) —
  `kind`, `start_day`/`end_day`, `summary`, `day_count`, `created_at` (ms, taken before the call: a day
  summary compacted after it makes the row stale and it is re-rolled), `source` (`thinker`). Written only by
  the period roller (§ The thinker); `put` replaces by `period`.
- **`activity_events`** (`activity-store.ts`): what the Activity view shows, persisted — one row per entry
  (`refId` updates rewrite it), with the log's capped tool args/outputs in `debug_json` (`capDebug`). Kept 7
  days (`ACTIVITY_KEEP_MS`), pruned at start and hourly; entries still `running` at start are failed as
  "Yuri restarted before this finished". Read back by `get_activity_page` (§4).
- Personality/profile markdown lives under `~/.yuri/` and `~/.yuri/people/`; read via
  `readYuriFile`, write via `writeYuriFile` (creates parent dirs).
- **Routines** are two tables (`routines`, `routine_runs`; `routine-store.ts`). `routines` holds the
  `schedule_json`, `delivery`, `allow_changes`, `enabled`, `anchor_at`, `next_run_at`, `last_run_id`
  — never a time zone. `routine_runs` is one row per run: `scheduled_for`, `late`, `status`
  (running/ready/failed/skipped), `summary`, `details_md`, `job_id`, `delivered_at`/`delivered_via`.
  Deleting a routine deletes its runs; a run still `running` at startup is failed as interrupted.

---

## 10. Process / workflow

- For non-trivial features, design first (the `docs/` folder holds prior specs + plans). Prefer
  small, verifiable steps.
- Use `*.test.ts` (vitest) next to source. Add tests for store logic, pure functions, and
  predicates. For voice/screen/engagement, note that full coverage needs a manual run in the app.
- When you finish substantive work, do a manual end-to-end check in the running app where the
  behavior is user-facing (audio, screen, engagement) — typecheck/tests alone don't prove those.
- Keep secrets out of the repo: API keys live in `.env` / `~/.yuri/config.json`, never committed.
