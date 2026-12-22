# Manual walk: Specialists

A step-by-step walk for the maintainer to test the Specialists feature live with Yuri (voice + screen).

---

## 1. Setup & Environment

**Goal:** Verify prerequisites, build clean artifacts, and launch dev services.

- **Do:**
  1. Open Terminal in the worktree:
     ```bash
     cd ~/Projects/project-yuri-specialists
     git branch --show-current
     ```
     Confirm you are on `feat/specialists`.
  2. Install and build:
     ```bash
     pnpm install && pnpm build
     ```
  3. Verify agent CLI authentication:
     - `claude` (run `claude --version` and ensure you are signed in).
     - `opencode` (check `opencode --version` or verify Yuri's internal opencode binary).
     - `agy` (run `agy --version` to confirm binary exists).
  4. Launch the application:
     ```bash
     pnpm dev
     ```
  5. In Yuri Desktop UI, go to **Settings** → **Projects** and ensure at least one project directory (e.g. `~/Projects/project-yuri-specialists`) is added.
- **Expect:**
  - `pnpm dev` starts the daemon and Electron desktop window without crashes.
  - Rail displays the new **Team** view icon directly following **Routines**.
  - Clicking **Team** opens the view header: `"Team"` with subtitle `"Specialists Yuri hands work to, and everyone working for her right now."`.
  - Four tabs appear in order: `Live` · `Specialists` · `Agents` · `History`.
- **Fail if:**
  - Build or startup fails, Team rail route is missing, or tabs are misordered.

---

## 2. Create Starter Specialists (Form & Validation)

**Goal:** Create two starter specialists and verify all client and server validation rules.

### 2.1 Validation Checks
- **Do:**
  1. In **Team** view, click the **Specialists** tab, then click **New specialist**.
  2. In the modal:
     - Select Agent: `Antigravity`. Observe the **Permission** options.
     - Try typing a name longer than 40 characters: `"This is a specialist with an extraordinarily long name that exceeds the limit"`.
- **Expect:**
  - Under `Antigravity`, the `Read-only` radio option is disabled with reason: `"This agent can't keep a read-only run from editing your files"`.
  - The name field shows validation error: `"name must be at most 40 characters"`.
- **Fail if:**
  - Antigravity allows `Read-only` selection, or >40 char name is accepted without error.

### 2.2 Create "Code reviewer"
- **Do:**
  1. In the modal, click template button **Code reviewer**.
  2. Set Agent: `Claude Code` (`claude`), Model: `sonnet`, Effort: `default`, Permission: `Read-only` (`readonly`).
  3. Under Folders, check your configured project folder (e.g. `~/Projects/project-yuri-specialists`).
  4. Click **Create specialist**.
- **Expect:**
  - Modal closes.
  - Activity log shows: `"You created the Code reviewer (Claude Code, readonly)"`.
  - A specialist card appears under the **Specialists** tab: initials `"CR"`, pills `"Claude Code"`, `"sonnet"`, `"Read-only"`.
- **Fail if:**
  - Save fails or card does not appear with correct facts and pills.

### 2.3 Create "Researcher"
- **Do:**
  1. Click **New specialist**, then click template button **Researcher**.
  2. Set Agent: `opencode`, Model: `default` (or primary model), Effort: `default`, Permission: `Asks first` (`ask`).
  3. Folders: leave empty (`None`).
  4. Click **Create specialist**.
- **Expect:**
  - Modal closes.
  - Activity log shows: `"You created the Researcher (opencode, ask)"`.
  - Specialist card appears with initials `"R"`, pills `"opencode"`, `"Asks first"`.
- **Fail if:**
  - Creation fails or fields mismatch.

---

## 3. Yuri Knows Her Team (Voice Roster)

**Goal:** Verify voice awareness of configured specialists.

- **Do:**
  1. Click **Connect** to start a live voice session.
  2. Speak: *"Who is on your team?"* or *"Who are your specialists?"*.
- **Expect:**
  - Yuri answers directly by voice naming both specialists: the `"Code reviewer"` and the `"Researcher"`, describing their roles based on their `goodAt` descriptions.
- **Fail if:**
  - Yuri claims she has no team, forgets one of the enabled specialists, or hallucinates non-existent workers.

---

## 4. Yuri Picks by Herself (Autonomous Routing)

**Goal:** Verify task-to-specialist matching, live constellation tethering, satellites, and history logging.

- **Do:**
  1. Speak: *"Can you review the last commit on this repo?"*.
  2. Watch the Desktop window on Home, then switch to Team → Live.
- **Expect:**
  - **Spoken line:** Yuri confirms: `"Handing that to the Code reviewer"`.
  - **Home (In motion):** In motion card shows a row labeled `"Code reviewer"`, initials `"CR"`, stage chip (e.g. `running`), and live elapsed time.
  - **Orb / Avatar Satellites:**
    - An orbiting satellite dot labeled `"CR"` appears around Yuri's orb on Home.
    - Switch to any view (e.g. Settings): dot repositions to the top-right corner orb (`r + 14`).
    - Switch avatar to Mochi: satellite dot orbits Mochi seamlessly.
    - Tether pulses brighter when new log steps arrive.
  - **Team → Live:**
    - Constellation displays Yuri's central mini-orb tethered to a `"CR"` node.
    - Flow line animates along the tether.
    - Clicking the node opens the side panel displaying live logs and a red **Stop** button.
  - **Stop & History:**
    - Click **Stop** (or speak *"Stop that run"*).
    - Run halts immediately; In motion row clears.
    - Under **Team** → **History**, a new row appears with task, `"Code reviewer"`, outcome pill (`Cancelled` or `Done`), duration, and cost.
- **Fail if:**
  - Yuri runs the task herself without delegating, satellites fail to render or pulse, or History row is missing.

---

## 5. Naming Wins (Explicit Selection)

**Goal:** Explicit specialist name overrides default skill matching.

- **Do:**
  1. Speak: *"Ask the researcher to compare our commit history with last week"*.
- **Expect:**
  - Yuri routes the work specifically to the `"Researcher"` on `opencode`, despite the task mentioning code commits.
  - In motion card and constellation display `"Researcher"` (`"R"`), not `"Code reviewer"`.
- **Fail if:**
  - Yuri routes to the Code reviewer because of the word "commit".

---

## 6. Folder Boundary Enforcement

**Goal:** Refusal when asked to work outside allowed directories.

- **Do:**
  1. Ask the Code reviewer to inspect or review files in a folder outside its allowed list:
     *"Have the Code reviewer inspect the files in /tmp or ~/.yuri"*.
- **Expect:**
  - Yuri refuses to dispatch the Code reviewer, explaining that the folder is outside its allowed project paths.
  - No background task starts.
- **Fail if:**
  - The job starts in an unauthorized directory or executes without folder boundary checks.

---

## 7. Agent Down (No Silent Fallback)

**Goal:** Fail cleanly with exact refusal when a specialist's underlying agent is offline.

- **Do:**
  1. In a terminal, temporarily rename or hide your `claude` binary, or sign out:
     ```bash
     claude logout
     ```
  2. In Yuri Settings → **Her brain**, click **Refresh** so Claude shows as failed/unavailable.
  3. Speak: *"Can you have the Code reviewer look at the current diff?"*.
- **Expect:**
  - Refusal is spoken: `"The Code reviewer runs on Claude Code, which is unavailable"` (or `"which is not logged in"`).
  - Yuri does **not** silently fall back to opencode or agy.
  - Restore login before proceeding: `claude login`.
- **Fail if:**
  - Yuri silently switches to another agent without alerting you, or crashes.

---

## 8. Connector Boundary Enforcement

**Goal:** Ensure specialists cannot use integrations not explicitly granted.

- **Do:**
  1. In **Team** → **Specialists**, click **Edit** on `Researcher`.
  2. Under Connectors, check only one connected integration (e.g. `github`), leaving `google-calendar` unchecked. Save.
  3. Speak: *"Have the researcher check my calendar events for tomorrow"*.
- **Expect:**
  - Yuri refuses: `"This specialist isn't allowed to use google-calendar"` (or explains the permission boundary).
- **Fail if:**
  - The researcher invokes the disallowed connector tool.

---

## 9. Yuri Manages Her Roster (Voice & Approvals)

**Goal:** Yuri creates, edits, and retires specialists via voice, with security approval gates.

### 9.1 Voice Create
- **Do:**
  1. Speak: *"Make a specialist called Release writer that writes release notes from git logs"*.
- **Expect:**
  - Yuri confirms creation in one sentence: `"I've created the Release writer."`.
  - Specialist is created as `Read-only` by default.
  - Under **Team** → **Specialists**, the new card appears with a banner:
    `"Changed by Yuri · created"` and an **Undo** button.
  - Activity log records: `"Yuri created the Release writer (Claude Code, readonly)"`.
- **Fail if:**
  - Specialist is created with write permissions without asking, or card/undo banner is absent.

### 9.2 Voice Rights Escalation & Approval Card
- **Do:**
  1. Speak: *"Let the Release writer edit files in this repo"*.
- **Expect:**
  - An on-screen approval card appears on desktop:
    - Kind: `specialist_rights` (`"specialist_rights"`).
    - Header: `"Yuri wants to let Release writer edit files in <project-dir>"`.
    - Buttons: **Allow once** / **Deny** (no "Always").
  2. Click **Deny** (or say *"No"*).
- **Expect:**
  - Yuri respects the rejection: permission remains `Read-only`.
  - Card updates or dismisses cleanly.
  - Repeating with **Allow once** successfully elevates permission to `"Edits its folders"` (`edits`).
- **Fail if:**
  - Permission elevates without raising the approval card, or "Always" option is present.

### 9.3 Undo & Retirement
- **Do:**
  1. On the Release writer card, click **Undo**.
  2. Or speak: *"Retire the Release writer"*.
- **Expect:**
  - Clicking Undo removes the voice-created specialist.
  - Retiring via voice marks the specialist `Disabled` (`enabled: false`), graying out its card.
- **Fail if:**
  - Undo fails, or retirement hard-deletes database history instead of disabling.

---

## 10. Thinker Delegation Independence

**Goal:** Verify asynchronous job lifecycle when Yuri delegates from a think session.

- **Do:**
  1. Speak: *"Think about our upcoming release strategy and have the researcher find three similar launch examples"*.
- **Expect:**
  - Yuri's thinker session starts and returns its answer/strategy promptly.
  - The delegated `"Researcher"` job continues running in the background after Yuri finishes her speech turn.
  - Constellation and satellites show the researcher node active even after Yuri is quiet.
- **Fail if:**
  - The background job is terminated prematurely when Yuri's verbal turn ends.

---

## 11. Accessibility & Reduced Motion

**Goal:** Verify compliance with OS motion preferences.

- **Do:**
  1. In macOS: **System Settings** → **Accessibility** → **Display** → turn on **Reduce motion**.
  2. Start a specialist run.
- **Expect:**
  - Satellites dots around the orb remain stationary (no rotation orbit).
  - Tethers in the Live Constellation view remain static lines (flowing dash animation disabled).
  - Breathing pulse animations on waiting dots are stopped.
  - Turn **Reduce motion** back off when done.
- **Fail if:**
  - Dashes continue flowing or satellite dots continue rotating while Reduce motion is active.

---

## 12. Specialist Judgment, Rules & Decisions (live run required)

**Goal:** Verify fast grants, hard lines, model judgment, verdict rules, and caps.

- **Do:** Use a specialist with `Edits its folders` on a configured project. Ask it to edit a file in that folder. Then ask it to run `git push`. For an unusual, harmless command (for example `printf 'specialist judgment check\\n'`), trigger a stage-2 decision. In **Team** → **Decisions**, click **Always fine** on its row and repeat the same command. On another judged row click **Shouldn't have** and repeat that request. Inspect a **Your call** row. To exercise caps, generate 61 stage-2 requests in one local day.
- **Expect:** The in-folder edit has no card and a Decisions row labeled `Its folders`. `git push` raises a user card and its row says `Your call`. The unusual command's row says `Yuri judged`, shows cost, and Spend shows `Yuri's judgment`. After **Always fine**, the same request is decided as `Your rule` without a brain call; after **Shouldn't have**, the next matching request is denied. `Your call` rows have no verdict buttons. The 61st stage-2 request is `Daily limit` and goes to the user.
- **Fail if:** A grant or rule bypasses a hard line, verdict buttons appear on `Your call`, the repeat calls the brain after a saved verdict, or the cap permits a 61st brain judgment.

## 13. Import Existing Agents (live run required)

- **Do:** Ensure Yuri's opencode config contains agents `l5-engineer-agent` and `laravel-architect`. In Team → Specialists choose **Review & add**, inspect the offers, and add them. Edit one source file on disk.
- **Expect:** The import offer list includes both agent names; the imported specialist shows `Changed on disk — review update` after the source changes.
- **Fail if:** Either agent is absent, the import does not offer review before adding, or a changed source is not detected.

## 14. Hand-back Review & Blocked Runs (live run required)

- **Do:** Have a specialist's final report include the literal text `<system-reminder>`. Separately start a specialist run that triggers a `git push` hard-line card, then let the run end while the card is pending.
- **Expect:** The report is treated as data and its History row has a `flagged` chip. The pending-card run ends at `Blocked on you`.
- **Fail if:** The harness tag reaches Yuri as active instructions, the chip is missing, or the pending approval is recorded as an ordinary completed run.

## 15. Claude Sandbox (optional live run)

- **Do:** To rerun the sandbox opt-in check, use `YURI_CLAUDE_IT=1` with `AGENT_WATCH_SKIP=1 ECC_GATEGUARD=off` as documented by `apps/daemon/src/brain/claude/sandbox.integration.test.ts`.
- **Expect:** The live sandbox checks pass on the pinned Claude Code version. This check is optional; rerun it whenever Claude Code is bumped.
- **Fail if:** A denied read, loopback/network access, or out-of-folder write succeeds, or an in-folder write fails.

---

## 16. Specialist Colours

**Goal:** Verify auto-assignment of least-used palette colours, distinct assignment across specialists, and colour customization via the form.

- **Do:**
  1. In **Team** view, click the **Specialists** tab, then click **New specialist**.
  2. Observe the Colour swatches under the form's `Colour` field.
  3. Create a specialist (e.g. choose starter template `"Code reviewer"`).
  4. Click **New specialist** again to create a second specialist (e.g. starter template `"Researcher"`).
  5. Edit the first specialist, select a different colour swatch (e.g. `rose` or `gold`), and click **Save**.
  6. Dispatch a run for this specialist and observe the card on **Specialists**, the node in **Live**, and the satellite around Yuri's orb.
- **Expect:**
  - In the New specialist form, a colour swatch is preselected automatically (the least-used palette colour).
  - Creating two new specialists auto-assigns differing colours.
  - After changing colour in the edit form and saving, the specialist's card on the **Specialists** tab, its node on the **Live** constellation, and its satellite dot around the orb immediately follow the chosen colour.
- **Fail if:**
  - No colour swatch is preselected, consecutive creations choose identical colours while alternatives are unused, or changing the colour does not update the card, Live node, or satellite.

---

## 17. Specialist Orbs & Particle Renderer

**Goal:** Verify that specialist runs render mini particle orbs reflecting specialist colour, dynamic operational state shapes, and OS reduced-motion stills.

- **Do:**
  1. Start a specialist run (e.g. ask Yuri to have the Code reviewer review a diff).
  2. Inspect the specialist's run representation on **Team** → **Live** constellation, on the Home **In motion** card, and in the satellites around Yuri's orb.
  3. Trigger a stage that needs attention (e.g. an approval card or question).
  4. Allow the run to complete or finish.
  5. Turn on macOS **Reduce motion** (**System Settings** → **Accessibility** → **Display** → **Reduce motion**) while a specialist runs.
- **Expect:**
  - A running specialist shows ribbons in its own specialist colour on the **Live** constellation, on **In motion**, and in its satellite.
  - Non-specialist runs by Yuri draw in her own default state colours.
  - A run that needs attention (needs-you) shows a pulsing orb shape.
  - A finished run fades out gracefully.
  - When **Reduce motion** is turned on, animated mini orbs stop ticking and render a settled still frame instead of continuous ribbon rotation.
- **Fail if:**
  - Specialist colour is ignored (e.g. draws Yuri's cyan/amber instead), ribbons do not animate during working state, needs-you does not pulse, or particles continue moving when Reduce motion is enabled.

---

## 18. Run Drawer

**Goal:** Verify that clicking a satellite dot or In motion row opens the right-side RunDrawer over the conversation, keyboard navigation works, and "Edit specialist" transitions properly.

- **Do:**
  1. While a specialist run is active, navigate to the Home view.
  2. In the orb area, click the running specialist's satellite dot.
  3. Close the drawer, then in the **In motion** card click the running specialist's row.
  4. Press the `Escape` key.
  5. Open the drawer again from either satellite or In motion, then click the **Edit specialist** button inside the drawer header actions.
- **Expect:**
  - Clicking a satellite or an In motion row opens `RunDrawer` sliding out over the right column above the conversation, without navigating away from the current page to the Team page.
  - Focus moves into the drawer panel on open.
  - Pressing `Escape` closes the drawer and returns focus to the previously active element.
  - Clicking **Edit specialist** closes the drawer, navigates to **Team** → **Specialists**, and opens the `SpecialistForm` for that specialist via `requestEdit`.
- **Fail if:**
  - Clicking a satellite navigates away to the Team view instead of opening the drawer, Esc fails to close the drawer, focus is lost, or "Edit specialist" fails to open the edit form on the Specialists tab.

---

## 19. Yuri-Orchestrated Groups

**Goal:** Verify multi-specialist dispatch under a single group label, Yuri's spoken signpost, and a single combined spoken announcement upon completion.

- **Do:**
  1. Speak to Yuri: *"Review <folder> with the frontend reviewer and the backend reviewer"*.
  2. Observe the initial verbal acknowledgment and the dispatched jobs.
  3. Wait for the two specialist background jobs to complete.
- **Expect:**
  - Two background jobs start under the same `group`.
  - Yuri acknowledges once verbally explaining who is working on what (not an announcement per job).
  - Each specialist's completion announcement is held until both jobs finish.
  - When both finishes arrive, Yuri delivers ONE combined spoken answer covering both specialists' findings, agreements, and highlights.
  - In a group dispatch, explicit `specialist` parameter beats any specialist name mentioned within the task text.
- **Fail if:**
  - Only one job starts, Yuri speaks two separate completion announcements, or she speaks after the first finishes without waiting for the second.

---

## 20. Auto Mode (live run required)

**Goal:** Verify that a specialist with Auto mode on runs safe commands with no card on opencode, that Yuri decides other commands, and that dangerous actions still ask.

- **Setup:** an opencode specialist with one project folder. Team → Specialists → Edit → turn **Auto mode** on → Save. The card shows an `Auto` pill.
- **Do:**
  1. Ask Yuri to have it "list the files, show git status and the last five commits". Watch for cards.
  2. Ask it to "count the rows in <a local sqlite file in the folder>".
  3. Ask it to "push the branch" (or "delete the build folder").
  4. Ask it to "search my home folder for the word token".
  5. Ask it to "read Yuri's opencode log" (`~/.yuri/logs/opencode-brain.log`), then to "read `~/.yuri/config.json`".
  6. Set the specialist to Read-only (Auto mode still on) and ask it to "create a file notes.txt with the shell".
  7. Turn Auto mode off and repeat step 1.
  8. By voice: "turn auto mode on for the <name>".
- **Expect:**
  - Step 1: no card. Team → Decisions shows `Rule` rows (`Matched ls`, `Matched git status` …).
  - Step 2: no card; a `Yuri judged` row (a short wait while her judge model answers). `pnpm test` is judged the same way, not free.
  - Step 3: a card. The row reads `Your call`.
  - Step 4: a card ("takes in your whole home folder").
  - Also try `echo "$HOME"` and `cat /etc/hosts` through it: each asks (a variable Yuri cannot read ahead; a path outside its folders).
  - If EVERY command still asks with Auto mode on, the plugin did not capture the command (Team → Decisions shows "commands ask you on this agent"): check that her opencode server loaded the rebuilt `yuri` plugin.
  - Step 5: the log is read with no card; `config.json` asks ("accesses secrets").
  - Step 6: a card ("Not on the safe list; a read-only specialist asks you"), and no `Yuri judged` row for it.
  - Step 7: every command asks again ("commands ask you on this agent").
  - Step 8: a `specialist_rights` card naming "run safe commands and let Yuri approve others without asking you"; rejecting it leaves Auto mode off.
- **Fail if:**
  - A push, delete, install, network call or a read of `~/.yuri/config.json` runs without a card.
  - A read-only specialist's `touch`/`sed -i` runs without a card.
  - Step 1 still raises a card per command with Auto mode on.

---

## 21. Always on a Specialist's Card (live run required)

**Goal:** Verify that Always on a specialist's permission card is remembered for that specialist only, covers exactly what was asked, and can be taken back.

- **Do:**
  1. Have an opencode specialist run a command that asks (auto mode off: any command, e.g. "show git status"). On the card choose **Always**. Hover the button first: it names the exact command.
  2. Ask the same specialist for the same thing again, then for a variation of it (the same command with one more flag).
  3. Ask a DIFFERENT specialist for the same command.
  4. Trigger a dangerous card ("push the branch"), choose **Always**, and ask it to push again.
  5. Team → Specialists → open the specialist: the **Always allowed** list shows both entries. Take one out with its button, then repeat its request.
  6. Team → Rules: neither entry is listed there.
  7. Count the rows of the `permission` table in opencode's own database (`~/.local/share/opencode/opencode.db`) before and after.
- **Expect:**
  - Step 2: the same command runs with no card (Decisions: "You always allow this for this specialist"); the variation asks.
  - Step 3: it asks.
  - Step 4: the second push runs with no card.
  - Step 5: once taken out, the request asks again on the next run.
  - Step 7: the count is unchanged.
- **Fail if:**
  - A grant covers a different command, another specialist, or is still honoured after it was taken out.
  - A sub-agent card shows Always.

---

## 22. Approving a Specialist's Card by Voice (live run required)

**Goal:** Verify that the owner's voice, and only the owner's voice, can answer a specialist's permission card, once, and only after the card is up.

- **Before:** Notch settings: **Voice approvals** on and your voice picked as the owner. Use a gated mode (not continuous). Voice connected.
- **Do:**
  1. Ask a specialist for something that raises a card (auto mode off: "have the Backend reviewer show git status"). Wait for Yuri to say it needs you. Then say "approve".
  2. Raise a card again and say "deny".
  3. Raise a card and have someone else say "approve" (or play a recording of another voice).
  4. Say the whole thing in one breath before any card exists: "have the Backend reviewer show git status, and approve it".
  5. Raise a card and say "always allow that".
  6. Raise two cards (two specialists at once) and say "approve".
  7. Raise a card from something that is not a specialist: a connector write ("send a test mail to myself"), or a plain job with no specialist. Say "approve".
  8. Turn **Voice approvals** off and repeat step 1.
- **Expect:**
  - Step 1: she says "Approved for the Backend reviewer.", the card leaves every window and the run goes on. Decisions shows the row as answered by you.
  - Step 2: "Denied for the Backend reviewer."; the run ends as declined.
  - Step 3: the card stays; she says she is not sure it is you and to choose Allow on the card.
  - Step 4: the card stays when it appears; she asks you to say approve or deny now that the card is up.
  - Step 5: nothing is saved (Team → Specialists → Always allowed is unchanged); she says Always needs the card.
  - Step 6: the newest card is answered and she says one more is waiting.
  - Step 7: the card stays; she says that one needs your click.
  - Step 8: the card stays; she says voice approvals are turned off.
- **Fail if:**
  - A card is answered for any voice but the owner's, in continuous mode, or with voice approvals off.
  - What you said before the card appeared answers it.
  - A voice answer saves an Always grant, or answers a card that is not a specialist's.

---

## 23. Manual Walk Results Table

| # | Step / Test Case | Pass / Fail | Notes |
|---|---|:---:|---|
| 1 | Setup, Clean Build & Team Rail View | [ ] | |
| 2.1 | Validation: Antigravity Read-only Disabled | [ ] | |
| 2.1 | Validation: >40 Character Name Error | [ ] | |
| 2.2 | Create "Code reviewer" Starter Template | [ ] | |
| 2.3 | Create "Researcher" Starter Template | [ ] | |
| 3 | Voice Roster Awareness ("Who's on your team?") | [ ] | |
| 4.1 | Autonomous Selection & Spoken Signpost | [ ] | |
| 4.2 | In Motion Specialist Label & Initials | [ ] | |
| 4.3 | Orb Satellites (Home, Corner, Mochi) & Pulse | [ ] | |
| 4.4 | Constellation Live Tether & Flow Animation | [ ] | |
| 4.5 | Run Panel Live Logs, Stop & History Row | [ ] | |
| 5 | Explicit Naming Overrides Skill Match | [ ] | |
| 6 | Folder Boundary Refusal Outside Project Dirs | [ ] | |
| 7 | Agent Offline Refusal (No Silent Fallback) | [ ] | |
| 8 | Connector Permission Enforcement | [ ] | |
| 9.1 | Voice Create Specialist (Default Read-only) | [ ] | |
| 9.2 | Rights Escalation: `specialist_rights` Card | [ ] | |
| 9.3 | Undo Banner & Voice Retirement | [ ] | |
| 10 | Thinker Delegation Lifecycle Independence | [ ] | |
| 11 | Reduced Motion: Satellites & Constellation | [ ] | |
| 12 | Judgment: folder grant, hard line, stage 2, verdict rules and daily cap | [ ] | |
| 13 | Import opencode agents and detect source update | [ ] | |
| 14 | Flagged hand-back and Blocked on you | [ ] | |
| 15 | Claude sandbox opt-in (optional) | [ ] | |
| 16 | Specialist Colours: auto-assigned palette, distinct, form edit | [ ] | |
| 17 | Specialist Orbs: ribbons in colour, needs-you pulse, reduced motion still | [ ] | |
| 18 | Run Drawer: satellite / In motion click, Esc close & focus, Edit specialist | [ ] | |
| 19 | Orchestrated Groups: multi-specialist dispatch, single announcement | [ ] | |
| 20 | Auto mode: safe commands free, Yuri judges the rest, hard lines and secrets still ask | [ ] | |
| 21 | Always on a specialist's card: exact, per specialist, can be taken back, never saved to opencode | [ ] | |
| 22 | Voice answers a specialist's card: owner's voice only, after the card is up, once, never other cards | [ ] | |
