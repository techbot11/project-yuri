# Specialist auto mode — design

Date: 2026-12-22. Status: approved 2026-12-22; built on `feat/specialist-auto-mode`.

## Why

A specialist stops for a card on almost every step. The decision log (`specialist_decisions`) holds 43 asks,
all from two fixed rules:

- 25 × "commands ask you on this agent": all four specialists run on opencode, where every shell command asks,
  `ls`, `find`, `git status` and `git diff` included. The shipped read-only list is only reached on Claude.
- 18 × "accesses secrets": commands that read `~/.yuri` (the database, logs, `config.json`).

The user wants a per-specialist switch: work without asking for reads, ask only for dangerous actions.

## Goals

- A specialist with auto mode on runs read-only commands without a card, on any agent.
- Commands that are not on the safe list are decided by Yuri's judgment instead of a card (the user's choice).
- Every hard line still asks. Auto mode never removes one.

## Non-goals

- No change for specialists with auto mode off.
- `~/.yuri` stays a secret path apart from the two narrow cases in "What a run needs from `~/.yuri`" below.
  The 18 logged asks stay: they were one run debugging Yuri itself (database, logs, `config.json`, job logs).
- No network without asking (`curl`, web fetch and search, `git fetch/pull/push`).
- No new sandbox for opencode or agy.

## Anti-goals

- A specialist that can approve its own cards.
- A read-only specialist that writes because a model said yes.

## Approaches

1. **Safe list only.** Listed read-only commands run; everything else asks. Nothing unknown runs unasked, but
   `sqlite3 … SELECT`, `pnpm test` and similar still raise cards.
2. **Safe list, then Yuri judges the rest.** Far fewer cards. On opencode and agy there is no sandbox, so a
   wrongly approved program runs with the user's full access.
3. **Sandbox opencode's shell first.** The right long-term wall, but opencode has no per-command sandbox to
   turn on; out of reach for this change.

**Picked: 2**, by the user on 2026-12-22, knowing the trade-off. The design below narrows the risk where it is
cheap to.

## Design

**The switch.** `Specialist.autoMode: boolean`, default off (column `auto_mode`, `addColumnIfMissing`; old
snapshots read as off). A toggle on the specialist form under Permission level: "Auto mode — runs safe
commands without asking; Yuri decides the rest; dangerous actions still ask." Changing it from the form is the
user's own click. Yuri turning it on (voice or her thinker) needs the existing `specialist_rights` on-screen
yes; a no, a timeout or no window leaves it off. Imports start with it off.

**Judgment order for a shell command, auto mode on** (`SpecialistJudge.decide`):

1. Hard lines, unchanged: ask.
2. Rules: the user's rules, shipped defaults, project scripts. A match allows or denies.
3. No match:
   - `ask` and `edits` specialists: Yuri's judge model decides (existing caps: 20 per run, 60 per day; then ask).
   - `readonly` specialists without a sandbox (opencode, agy, Claude when its sandbox is unavailable): ask.
     Read-only stays enforced by rules, never by a model.

With auto mode off, shell on opencode and agy asks exactly as today.

**Wider safe list** (`READ_ONLY_COMMANDS`, applies to every specialist's rules, shown in Team → Rules as
switchable defaults like the others): adds `echo`, `pwd`, `head`, `tail`, `wc`, `sort`, `uniq`, `cut`, `which`,
`file`, `stat`, `du`, `tree`, `date`, `basename`, `dirname`, `realpath`, `diff`, `git rev-parse`,
`git ls-files`, `git blame`, `git describe`. Left out on purpose: `env`/`printenv`/`jq` (print the
environment), `ps`, `sed`, `awk`, `git grep` (can write or start a program).
`unsafeDefault` learns their writing forms (`sort -o`, `tree -o`, `uniq` with an output file, `file -C`) and
stops treating `2>&1` as a write.

**opencode sends commands one by one.** Its permission ask carries each simple command of a line as its own
resource (verified in the 2.6.3 build: `resources: commands.map(c => c.resource)`); pipes and loops are gone.
Today the daemon joins them with a space, so `ls | head` reads as one `ls`. They will be joined with newlines so
each is checked on its own, and one hard line or one unmatched command decides for the whole line. Because the
pipe is not visible, a bare interpreter that would read its program from a pipe (`sh`, `bash`, `python3`,
`node`, … with no script) becomes a hard line, for every agent.

**Standing in for the sandbox (added while building, then rebuilt after review, 2026-12-22).** The safe list was
written for Claude, where the OS sandbox denies reads of `~/.yuri`. On an unsandboxed run `grep -r x ~` or
`cat ~/.yur*/daemon-token` would have printed Yuri's tokens with no card. A first fix listed the dangerous forms; an
independent review then proved about forty ways past that list (`cat <~/.yuri/daemon-token`, `sort "-o" ~/.zshrc`,
`find . -e\xec …`), and three structural gaps. What shipped instead:

- *An allow-list of syntax* (`plain-shell.ts`). An unsandboxed command passes only if every word can be read ahead
  exactly as the shell will see it, and every path in it is inside the specialist's folders or one of the
  `~/.yuri` read exceptions. Anything else asks: `$VAR`, backticks, `\`, `( )`, `{ }`, `<`, `#`, a lone `&`, quotes
  inside a word, `VAR=x`, `export`. The rules then see the dequoted words.
- *What is judged is what runs.* opencode's ask leaves out `cd`, `VAR=x`, `export …` and the tool's folder, so the
  plugin captures the shell tool's own input and the daemon judges that; with none captured the command asks.
  agy's judge gets the command and its real folder, not the card's text.
- *Scripts are not free without a sandbox.* `pnpm test` and the like go to Yuri's judge on opencode and agy.
- *Widening needs a yes.* Raising the level, adding folders or moving the agent of a specialist that is in auto
  mode asks, as turning it on does.

The cost: a command that uses a shell variable, a backslash, parentheses, a comment, or a path outside its
folders asks, even when harmless (`echo "$f"`, `grep "/api" src`, `cat /etc/hosts`).

For every agent: a file tool pointed at the home folder or above it is a hard line; process substitution, an
unquoted comment and a continued line are unreadable syntax; a single `&` separates commands;
`/System/Volumes/Data/…` is read as the path it aliases.

**opencode grant check.** `grantCheck` stops forcing `allow: false` for `shell` when the session's specialist
has auto mode on; sub-agents still always ask. A Yuri "deny" still falls back to a card (the hook can only raise
an ask to allow).

**What a run needs from `~/.yuri`** (checked 2026-12-22 against `hardLine` with real paths). Memory, notes,
people, the playbook and connectors reach a run through the brief, the `yuri_*` tools and the hub, never the
file system. Two things do go through it, and both hit a hard line today, in every mode:

- *Its own saved output.* opencode keeps a command's full output in a file when it is over 2,000 lines or
  50 KB (`fullOutputPath`) and hands the model that path. Her server's data folder is
  `~/.yuri/opencode-home/data/opencode/`, so reading it back asks "accesses secrets" (by the read tool, by
  `grep`, and as an outside-folder ask). Change: a READ of one exact file, `…/tool-output/tool_<12 hex>…` or
  `…/shell/<hash>/<id>.out`, is not a secret. The folders themselves stay secret, so a run cannot list them and
  can only open a file whose name opencode gave it.
- *Its working folder when it has none.* A specialist with no folders runs in `~/.yuri/workspace`, where every
  command asks "runs outside its folders" and every read or edit asks "accesses secrets". Change:
  `~/.yuri/workspace` is not a secret path, and it counts as the folder of a specialist that has none.

- *Logs and job logs* (the user's decision, 2026-12-22). READING or listing `~/.yuri/logs/**` and
  `~/.yuri/jobs/**` is not a secret, so a run that is looking into Yuri's own behaviour can read them unasked.
  Scanned that day: 173 files, none held the daemon token, her opencode password, a Gemini key, or a
  bearer/API-key-shaped string. They do hold the text of other jobs' work (a routine that read mail, say), so
  this is a privacy choice, not a credentials one; sending anything out still asks (network is a hard line).

All three exceptions are for reads only: a write, a redirect or an edit into any path under `~/.yuri` other
than the workspace still asks, whatever the specialist's folders are.

Everything else under `~/.yuri` stays secret: `daemon-token`, `opencode-brain.password`, `agent-tokens.json`,
`config.json` and its backups (the Gemini key), `yuri.db` and its backups, `brain-runs/`, `claude-brain/`,
`voice-clips/`, `people/`, `vault/`. A task that needs those keeps asking.

Claude specialists: the OS sandbox denies shell reads of all of `~/.yuri` (`sandbox.ts`) and is left as it is
(it was live-verified as one whole-folder deny; changing it means re-running that spike). There the logs are
readable with the Read tool, not with shell commands.

**Cheap walls for the unsandboxed case.**

- The `yuri` plugin registers opencode's `shell` `create.before` hook and removes `OPENCODE_PASSWORD`,
  `OPENCODE_SERVER_PASSWORD` and `OPENCODE_CONFIG_CONTENT` from every command's environment on her server
  (verified: the hook's `env` is the full environment and `undefined` values are dropped). Registered only when
  the build offers it.
- The judge prompt says when a command runs without a sandbox, and to allow only when the command text itself
  shows what it does.

**What is still open to a wrong "allow" on opencode/agy:** a program the judge approves (`node script.js`,
a project's test script) runs as the user and could read `~/.yuri` files or reach her loopback ports. This is
the accepted cost of approach 2.

## Always on a specialist's card (added 2026-12-22, the user's decision)

Before: "Always" was never remembered for the specialist that asked. On opencode it saved a wildcard pattern
for the whole project in opencode's own database, for every session, after which nothing of Yuri's was asked
again; on Claude the button showed but counted as once; on agy nothing was saved.

Now the button is on every specialist card, dangerous actions included. It saves an exact grant for that one
specialist (this command, this file or this tool, nothing appended), which the judgment honours before the hard
lines. Each specialist lists its grants under "Always allowed" in Team → Specialists; taking one out makes the
next run ask again. Nothing is saved to the agent. No Always on a sub-agent card, or when Yuri could not see the
whole command. The 16 project rules already in opencode's database are not touched.

## Answering a specialist's card by voice (added 2026-12-22, the user's decision)

Before: `answer_approval` answered only the user's own terminal agents' (`aw-`) requests. A specialist's card
stayed until it was clicked, and Yuri said nothing was waiting.

Now the owner's voice may answer a card raised by a specialist's run, "only if it matches my voice" (the user).
The rules, all checked in code with no model call:

- Everything voice approval already needs: the setting on, an owner picked, speaker ID working, not continuous
  mode, and the latest utterance matched to the owner by voiceprint within 20 s.
- That matched utterance must be NEWER than the card. Yuri raised the request herself, so what the owner said to
  start the work can never count as its yes.
- Once only. "Always" by voice is refused; it needs the card.
- One card per call, the newest, unless the user's own terminal agent asked more recently. The answer names the
  specialist and how many more wait.
- Every other card of her own team still needs a click: her thinking, a plain job, a routine, connector writes,
  and the deliberate-yes kinds (rights changes, allow-changes, over budget, self changes).

Limit, said plainly: the voiceprint proves the owner spoke after the card appeared; that the words were a yes is
still the voice model's reading. A card for a dangerous action is answerable the same way.

## Touches

`packages/shared-types/src/specialist.ts`; `packages/memory-engine/src/{db,specialist-store}.ts`;
`apps/daemon/src/specialists/{judge,judge-prompt,rules,hard-lines,yuri-tools,import}.ts`; `server.ts` (opencode
judge call) and `connectors/plugin-routes.ts` (`grantCheck`); `packages/opencode-plugin/src/{index,hooks}.ts`;
renderer `SpecialistForm.tsx`, `stores/specialists.ts`, `lib/team/specialist-ui.ts`; tests beside each;
`CLAUDE.md` (Specialists) and `docs/TESTING-specialists.md`.

## Left to the builder

Exact toggle wording and placement, the `specialist_rights` card text for auto mode, and test layout.

## Checks

Unit tests for the judgment order (auto on/off × readonly/ask/edits × sandboxed or not), the wider list and its
unsafe forms, newline-joined opencode commands, the bare-interpreter hard line, the grant check, the env hook
and the rights ask. `typecheck` → `test` → `build` for shared-types, memory-engine, opencode-plugin, daemon and
desktop-ui. A manual run in the app with an opencode specialist is needed to see the cards actually drop.
