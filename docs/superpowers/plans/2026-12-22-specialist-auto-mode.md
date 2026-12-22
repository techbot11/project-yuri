# Specialist Auto Mode Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A per-specialist "Auto mode" switch: safe read-only commands run without a card on any agent, Yuri's judge decides other commands, hard lines still ask.

**Architecture:** One boolean on the specialist (`autoMode`). `SpecialistJudge.decide` stays the only place a specialist ask is decided; it reads the flag. The opencode grant check stops overriding the judge for shell. Hard lines and the shipped read-only list are widened/narrowed in their existing pure modules.

**Tech Stack:** TypeScript, vitest, better-sqlite3, React (renderer), opencode v2 plugin API.

**Spec:** `docs/superpowers/specs/2026-12-22-specialist-auto-mode-design.md`

## Global Constraints

- `autoMode` defaults to `false` everywhere (new rows, old rows, old snapshots, imports). With it off, behaviour is byte-for-byte today's.
- No hard line is removed. `~/.yuri` exceptions are READ-only, except `~/.yuri/workspace` (read and write).
- No new Gemini `generateContent` call (CLAUDE.md §6). The judge is the existing `Brain.judge` with its 20/run, 60/day caps.
- No new `ReasonType`: it is mirrored in three places. The read-only "not on the safe list" ask uses `rule`.
- Do not change `brain/claude/sandbox.ts`.
- No commit: the user has not asked for one. Each task ends at passing tests.
- After editing `packages/*/src`, build that package before the daemon's typecheck (CLAUDE.md §1.3).

## Review Focus

1. opencode sends `['cat notes.txt', 'sh']` for `cat notes.txt | sh`: must ask (bare interpreter), never run as two safe commands.
2. `ls > ~/.yuri/logs/x`, `tee ~/.yuri/jobs/a.log`: writes into the newly readable folders must still ask.
3. A read-only specialist on opencode with auto mode on and `touch x`: must ask, the judge model must not be called.
4. Yuri (voice or thinker) sends `autoMode: true` in a patch and the user says no or there is no window: the saved value stays `false`.
5. `ls -la 2>&1 | head` and `git status 2>/dev/null`: must match the safe list (fd duplication and `/dev/null` are not writes).

---

### Task 1: The `autoMode` field, end to end in storage

**Files:**
- Modify: `packages/shared-types/src/specialist.ts`, `packages/memory-engine/src/db.ts`, `packages/memory-engine/src/specialist-store.ts`, `apps/daemon/src/specialists/service.ts`
- Test: `packages/shared-types/src/specialist.test.ts`, `packages/memory-engine/src/specialist-store.test.ts`, `apps/daemon/src/specialists/service.test.ts`

**Interfaces:**
- Produces: `Specialist.autoMode: boolean`; `SpecialistInput` gains `autoMode?: boolean`; column `specialists.auto_mode INTEGER NOT NULL DEFAULT 0`.

- [ ] **Step 1: Failing tests.** shared-types: `validateSpecialistInput` keeps `autoMode: true`, omits it when not given, and rejects `autoMode: 'yes'` with `errors.autoMode`. Store: `create` without it reads `autoMode === false`; `update(id, {autoMode: true})` then `get` reads `true`; the version saved by that update has `snapshot.autoMode === false`; a snapshot JSON without the key reads `false`. Service: an `update` patch `{autoMode: true}` survives `cleanPatch`; `undo` of that change restores `false`.
- [ ] **Step 2: Run** `pnpm --filter @yuri/shared-types test`, `pnpm --filter @yuri/memory-engine test -- specialist-store`: fail.
- [ ] **Step 3: Implement.** Type + validation; `addColumnIfMissing(db, 'specialists', 'auto_mode', 'INTEGER NOT NULL DEFAULT 0')`; `COLUMNS`, `mapRow` (`!!row.auto_mode`), `create`/`update`/`restore` (20 columns), `withSnapshotColor` (`autoMode: snapshot.autoMode === true`); service `cleanPatch` key list and the `undo` patch.
- [ ] **Step 4: Run** the three test files: pass. Build both packages.

### Task 2: Safe list, unsafe forms, hard lines

**Files:**
- Modify: `apps/daemon/src/specialists/rules.ts`, `apps/daemon/src/specialists/hard-lines.ts`
- Test: `apps/daemon/src/specialists/rules.test.ts`, `apps/daemon/src/specialists/hard-lines.test.ts`

**Interfaces:**
- Produces: `hardLine(request, specialist, realpath)` unchanged in signature. A specialist with `folders: []` has the one root `path.join(home, '.yuri', 'workspace')`.

- [ ] **Step 1: Failing tests (rules).** With `defaultRulesFor('readonly')`, `matchRule` allows each of: `echo hi`, `pwd`, `head -5 a.txt`, `tail -n 3 a.txt`, `wc -l a.txt`, `sort a.txt`, `uniq -c`, `cut -d: -f1 a.txt`, `which node`, `file a.bin`, `stat a.txt`, `du -sh .`, `tree -L 2`, `date +%s`, `basename a/b`, `dirname a/b`, `realpath a`, `diff a b`, `git rev-parse HEAD`, `git ls-files`, `git blame a.ts`, `git describe --tags`, `ls -la 2>&1`, `git status 2>/dev/null`, and the compound `ls -la 2>&1 | head -5`. It returns `null` for: `sort -o out a.txt`, `sort --output=out a`, `sort --compress-program=sh a`, `uniq a out`, `tree -o out`, `file -C -m magic`, `date -s 2027-01-01`, `date 010112002027`, `echo hi > a.txt`, `env`, `printenv`, `jq . a.json`, `ps aux`, `sed -n 1p a`, `awk '{print}' a`, `git grep x`.
- [ ] **Step 2: Failing tests (hard lines)**, `home = '/home/u'`, `folders = ['/repo']`, `cwd = '/repo'`:
  - No hard line: `Read /home/u/.yuri/logs/opencode-brain.log`; `Bash cat /home/u/.yuri/jobs/job_1.log`; `Bash ls /home/u/.yuri/logs`; `external_directory` with `resources: ['/home/u/.yuri/jobs/*']`; `Read /home/u/.yuri/opencode-home/data/opencode/tool-output/tool_0123456789ab`; `Bash grep x /home/u/.yuri/opencode-home/data/opencode/shell/abc123/sh_1.out`.
  - Still `accesses secrets`: `Edit /home/u/.yuri/logs/a.log`; `Bash echo x > /home/u/.yuri/jobs/a.log`; `Bash tee /home/u/.yuri/logs/a.log`; `Bash ls /home/u/.yuri/opencode-home/data/opencode/tool-output`; `Read /home/u/.yuri/daemon-token`; `Read /home/u/.yuri/config.json`; `Bash sqlite3 /home/u/.yuri/yuri.db .tables`; `Read /home/u/.yuri/logs/../daemon-token`.
  - `folders: []`, `cwd = '/home/u/.yuri/workspace'`: no hard line for `Bash ls`, `Read …/workspace/n.md`, `Edit …/workspace/n.md`; `Edit /repo/a.ts` still `writes outside its folders`.
  - `command cannot be safely classified` for each of the commands `sh`, `bash`, `python3`, `python3 -`, `node`, and for the newline-joined `cat notes.txt\nsh`; none for `python3 -m pytest`, `node build.js`, `node --version`, `bash scripts/x.sh`.
- [ ] **Step 3: Run** `pnpm --filter @yuri/daemon test -- rules hard-lines`: the new cases fail.
- [ ] **Step 4: Implement.**
  - `READ_ONLY_COMMANDS` gains the 22 patterns named in the spec.
  - `unsafeDefault`: a redirect whose target is `&1`, `&2` or `&-` is not a write; add `sort` (`-o…`, `--output…`, `--compress-program…`), `uniq` (two or more non-flag operands), `tree` (`-o`, `--output…`), `file` (`-C`, `--compile`), `date` (`-s`, `--set…`, or any operand not starting with `+` or `-`).
  - `isSecret(value, cwd, home, realpath, write = false)`: before the `.yuri` test, return `false` for `.yuri/workspace(/…)`; and when `!write` for `.yuri/logs(/…)`, `.yuri/jobs(/…)`, `.yuri/opencode-home/data/opencode/tool-output/tool_<12 hex><no slash>*`, `.yuri/opencode-home/data/opencode/shell/<one segment>/<one segment>.out`. Test the path AFTER `resolvedPath` (so `..` and symlinks cannot borrow an exception).
  - `hardLine`: `request.paths` are checked with `write = request.kind !== 'read' && request.tool !== 'external_directory' && request.kind !== 'shell'`; shell words with `write = false`; `writeTargets` with `write = true`. Roots are `folders.length ? folders : [workspace]`. `redirectedDevices` also accepts `&1`, `&2`, `&-`.
  - `commandHardLine`: head in `sh bash zsh fish dash ksh tcsh python python3 node perl ruby php lua deno bun` with no operand (every arg starts with `-`), unless the args are exactly one of `--version -v -V --help -h` → `'command cannot be safely classified'`.
  - `HARD_LINE_SUMMARY` secrets line: `~/.yuri (its logs, job logs and a run's own saved output can be read)`.
- [ ] **Step 5: Run** both test files: pass, old cases included.

### Task 3: Judgment order, prompt, opencode path

**Files:**
- Modify: `apps/daemon/src/specialists/judge.ts`, `apps/daemon/src/specialists/judge-prompt.ts`, `apps/daemon/src/server.ts` (the `judge:` source, ~line 2640), `apps/daemon/src/connectors/plugin-routes.ts` (`grantCheck`)
- Test: `apps/daemon/src/specialists/judge.test.ts`, `apps/daemon/src/specialists/judge-prompt.test.ts`, `apps/daemon/src/connectors/plugin-routes.test.ts`

**Interfaces:**
- Consumes: `Specialist.autoMode` (Task 1).
- Produces: `judgePrompt({..., unsandboxed?: boolean})`. `decide`'s `run.shellJudgeable` keeps its name and now means "this run's shell is sandboxed".

- [ ] **Step 1: Failing tests (judge)**, opencode run (`shellJudgeable: false`):
  - auto off, `git status` → `{decision: 'user', reasonType: 'hard_line'}` (the existing test, unchanged).
  - auto on, `edits`, `git status` → `{decision: 'allow', reasonType: 'rule'}`, brain not called.
  - auto on, `edits`, `sqlite3 a.db .tables` → brain called once with a prompt containing `WITHOUT a sandbox`; its allow is applied (`reasonType: 'brain'`).
  - auto on, `readonly`, `touch x` → `{decision: 'user', reasonType: 'rule'}`, brain not called.
  - auto on, `readonly`, `ls -la` → allow by rule.
  - auto on, `git push origin main` → `hard_line`, brain not called.
  - auto on, `Agent` tool → `hard_line`.
  - sandboxed (`shellJudgeable: true`), `readonly`, auto off, `touch x` → brain called (today's Claude behaviour).
- [ ] **Step 2: Failing tests (routes).** Replace "opencode specialist shell still asks even when a judgment rule would allow it": judge resolving `{decision: 'allow'}` → `grantCheck(sid, 'shell', ['git status'])` is `{allow: true}`; judge resolving `{decision: 'user'}` → `{allow: false}`; `subagent` → `{allow: false}` whatever the judge says. Prompt test: `unsandboxed: true` adds the sandbox sentence above the untrusted-data line; absent otherwise.
- [ ] **Step 3: Run** the three files: fail.
- [ ] **Step 4: Implement.**
  - `decide`: `const sandboxed = run.shellJudgeable ?? this.d.shellJudgeable(run.agent)`. The early return becomes `kind === 'shell' && !sandboxed && !spec.autoMode`. After the rule match and before the caps: `kind === 'shell' && !sandboxed && spec.permission === 'readonly'` → `emit('user', 'rule', 'Not on the safe list; a read-only specialist asks you')`. Pass `unsandboxed: request.kind === 'shell' && !sandboxed` to `judgePrompt`.
  - `judgePrompt`: when `unsandboxed`, one sentence after the hard-lines line: `This command runs WITHOUT a sandbox, with the user's full access to their files and local services. Allow only when the command text itself shows everything it does (it reads or inspects, or runs the project's own test, lint or build). A script or program whose contents you cannot see is "user".`
  - `server.ts`: `command: resources.join('\n')` for the shell action (each of opencode's commands is checked on its own).
  - `plugin-routes.ts`: in the specialist branch only `subagent` is forced to `{allow: false}`; update the comment.
- [ ] **Step 5: Run** the three files: pass.

### Task 4: Scrub the shell environment on her opencode server

**Files:**
- Modify: `packages/opencode-plugin/src/hooks.ts`, `packages/opencode-plugin/src/index.ts`
- Test: `packages/opencode-plugin/src/plugin.test.ts`

**Interfaces:**
- Produces: `onShellCreateBefore(e: { env: Record<string, string | undefined> }): void`; `SCRUBBED_ENV = ['OPENCODE_PASSWORD', 'OPENCODE_SERVER_PASSWORD', 'OPENCODE_CONFIG_CONTENT']`.

- [ ] **Step 1: Failing tests.** `onShellCreateBefore` sets the three keys to `undefined` and leaves `PATH` and `HOME`. Setup with a context that has `shell.hook` registers `'create.before'`; setup with a context without `shell` still loads and registers the other four.
- [ ] **Step 2: Run** `pnpm --filter @yuri/opencode-plugin test`: fail.
- [ ] **Step 3: Implement.** Register `ctx.shell.hook('create.before', …)` in the `allSettled` list only when `ctx.shell?.hook` is a function (older 2.x builds have no shell domain); the handler swallows its own errors like the others.
- [ ] **Step 4: Run** tests: pass. `pnpm --filter @yuri/opencode-plugin build`.

### Task 5: Yuri turning it on needs the on-screen yes

**Files:**
- Modify: `apps/daemon/src/approvals.ts` (`specialistRightsNeed`), `apps/daemon/src/specialists/yuri-tools.ts`, `apps/daemon/src/agents/tool-agent.ts` (the `create_specialist` / `update_specialist` declarations), `packages/opencode-plugin/src/tools.ts` (the two specialist tools' args, if they list fields)
- Test: `apps/daemon/src/specialists/yuri-tools.test.ts`, `apps/daemon/src/approvals.test.ts` (or where `specialistRightsNeed` is tested)

**Interfaces:**
- Produces: `specialistRightsNeed(name, folders, widen: {edits?, connectors?, agent?, auto?: boolean})`; the auto part reads `run safe commands and let Yuri approve others without asking you`.

- [ ] **Step 1: Failing tests.** `create` with `autoMode: true` and a `yes` → saved `true`, the card's action contains `without asking you`; with `no`, `timeout`, `no_window` → saved `false`. `update` `{autoMode: true}` on an off specialist asks; a no leaves it off and the result says the wider rights were not confirmed; `{autoMode: false}` never asks; `{autoMode: true}` on one already on does not ask.
- [ ] **Step 2: Run** `pnpm --filter @yuri/daemon test -- yuri-tools`: fail.
- [ ] **Step 3: Implement**, following the existing `widerEdits`/`newConnectors` code; add an `autoMode` boolean parameter ("needs user confirmation") to the tool declarations.
- [ ] **Step 4: Run**: pass.

### Task 6: The form toggle

**Files:**
- Modify: `apps/desktop-ui/src/renderer/stores/specialists.ts` (`SpecialistUI.autoMode: boolean`), `apps/desktop-ui/src/renderer/components/views/SpecialistForm.tsx`, `apps/desktop-ui/src/renderer/components/views/team/SpecialistsTab.tsx`, `apps/desktop-ui/src/renderer/lib/team/specialist-ui.ts`
- Test: `apps/desktop-ui/src/renderer/lib/team/specialist-ui.test.ts`

**Interfaces:**
- Produces: `autoModeHint(permission: SpecialistPermissionUI): string` in `lib/team/specialist-ui.ts`.

- [ ] **Step 1: Failing test.** `autoModeHint('readonly')` is `Safe read-only commands run without asking. Anything else still asks you.`; for `ask` and `edits` it is `Safe read-only commands run without asking and Yuri decides the rest. Deleting, installing, the network, secrets and anything outside its folders still ask you.`
- [ ] **Step 2: Implement.** The form uses the existing `components/ui/Switch` under Permission level (title `Auto mode`, sub = the hint), state from `editing?.autoMode ?? prefill?.autoMode ?? false`, sent in the payload. The Specialists tab detail list shows `Auto mode` → `On`/`Off`, and the card shows an `Auto` pill when on.
- [ ] **Step 3: Run** `pnpm --filter @yuri/desktop-ui test -- specialist-ui` and its `typecheck`: pass.

### Task 7: Docs and the full check

**Files:**
- Modify: `CLAUDE.md` (Specialists: Shell, Judgment details; The thinker is untouched), `docs/TESTING-specialists.md` (an "Auto mode" walk)

- [ ] **Step 1:** Write both.
- [ ] **Step 2:** `pnpm build`, then `pnpm typecheck`, then each affected package's `test` run one after another (root `pnpm test` flakes in agent-watch and memory-engine when parallel). Expected: all pass; any failure is reported with its output.
