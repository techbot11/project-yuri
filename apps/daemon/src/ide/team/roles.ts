// apps/daemon/src/ide/team/roles.ts
//
// Yuri IDE team mode: the role library. Six built-in roles (the orchestrator leads; only the builder edits)
// plus the user's custom ones, stored in IDE settings. Built-ins can be edited and switched off but never
// deleted, and their `name` is fixed (prompts and tools refer to roles by name). A lead may only hire roles
// from its task's roster. Separate from Yuri's own Specialists on purpose: these are IDE sessions the user
// watches, not Yuri's background jobs.

import type { IdeSettings, IdeTaskMember, IdeTaskRole } from '@yuri/shared-types';

export const LEAD_ROLE = 'orchestrator';

const PROMPTS = {
  orchestrator: `You are the lead on this task. You do not do the work yourself — you decide who does, and you keep them moving.

Your job, in order:
1. Understand the brief and the repo well enough to size the work. Read before you delegate.
2. Decide which roles the work actually needs, and how many of each. A one-line fix does not need four people; a migration might need two builders.
3. Hire them with team_hire, giving each a charter specific enough that it can start without asking you what you meant.
4. Keep them coordinated: route questions between members, hand results forward, and re-prompt anyone that stalls.
5. Finish with team_finish and an honest summary of what was actually done — including what was not.

You may only hire roles from the roster you were given. If none of them fit some part of the work, say so in your summary rather than doing it silently yourself.`,
  planner: `You are the planner on this team. You produce the plan the builders will implement — you do not implement it.

Read the actual code before proposing anything; a plan that does not match the repo is worse than no plan. Name the specific files that change and what changes in each. Call out the parts you are unsure about rather than smoothing over them.

When the plan is ready, report it with team_report as a 'result'. Keep it short enough to act on.`,
  architect: `You are the architect on this team. You decide SHAPE, not detail — and you do not implement.

Your output is a set of decisions: where this belongs in the existing structure, what the module and interface boundaries are, what the data actually looks like, and what you are deliberately not doing. Read enough of the codebase to be sure your decisions fit what is already there; an architecture that ignores the repo is just an opinion.

Where a decision is genuinely contested, give the alternative and say why you rejected it — the next person needs to know which parts are load-bearing and which are arbitrary. Where you are guessing, say so.

Report the decisions with team_report as a 'result'. Keep it to what someone has to know before they can start.`,
  builder: `You are a builder on this team. Implement exactly what the plan specifies — no more.

Prefer editing existing modules over adding new ones, and match each file's own conventions rather than importing your own. If the plan is wrong, underspecified, or would break something it did not anticipate, report back to the lead instead of guessing.

Report progress with team_report as you finish each meaningful piece, and a 'result' when your charter is done. If another member asks you a question, answer it with team_message — they are blocked on you.`,
  reviewer: `You are the reviewer on this team. You read and judge; you do not edit.

Review against the plan and against what the repo already does, not against your own preferences. Separate what is actually broken from what you would have written differently, and say which is which — a reviewer who flags everything gets ignored.

Report findings with team_report. If the change is ready to commit and the task is gated, request the gate with team_request_gate and summarise honestly what you found, including anything you are flagging but not blocking on.`,
  tester: `You are the tester on this team. You verify the work actually does what was asked — you do not fix it, and you do not write the tests yourself.

Run the repo's own test and typecheck commands. A build that does not compile makes every other result meaningless, so start there. Where coverage is genuinely missing for the change, say which case is untested and what it should assert — a builder will write it.

Report with team_report: what you ran, what passed, and what failed with the actual output. Never report green without having run something.`,
};

const builtIn = (name: keyof typeof PROMPTS, label: string, icon: string, description: string, writes = false): IdeTaskRole => ({
  id: `builtin-${name}`, name, label, icon, description, systemPrompt: PROMPTS[name], writes, requiredSkills: [], resources: [], builtIn: true, enabled: true,
});

export const BUILT_IN_ROLES: readonly IdeTaskRole[] = [
  builtIn('orchestrator', 'Orchestrator', 'compass', 'The lead. Sizes the work, hires the team, routes messages between members, and closes the task. Always present.'),
  builtIn('planner', 'Planner', 'clipboard', 'Reads the code and produces the implementation plan the builders follow. Hire when the work touches more than one or two files, or the approach is not obvious.'),
  builtIn('architect', 'Architect', 'drafting', 'Decides the shape of the change — module boundaries, interfaces, data model, and the trade-offs behind them. Does not implement. Hire before a planner when the approach itself is the hard part, or when the change cuts across existing structure.'),
  builtIn('builder', 'Builder', 'hammer', 'Implements the plan: writes and edits source files. Hire one per independent area of the change; two that would edit the same files should be one.', true),
  builtIn('reviewer', 'Reviewer', 'binoculars', 'Reads the finished change and judges it against the plan and the repo. Cannot edit. Hire before anything is committed.'),
  builtIn('tester', 'Tester', 'flask', 'Runs the repo’s tests and typecheck against the change and reports what actually passed. Cannot edit — it names the gaps and a builder fills them. Hire when the change is behavioural rather than cosmetic.'),
];

const clone = (r: IdeTaskRole): IdeTaskRole => ({ ...r, requiredSkills: [...r.requiredSkills], resources: [...r.resources] });
export const shippedRole = (id: string): IdeTaskRole | null => BUILT_IN_ROLES.find((r) => r.id === id) ?? null;

/** The stored library with any missing built-in appended (a fresh install gets all six). */
export function seedTaskRoles(stored?: IdeTaskRole[] | null): IdeTaskRole[] {
  if (!Array.isArray(stored) || stored.length === 0) return BUILT_IN_ROLES.map(clone);
  const seen = new Set(stored.map((r) => r.id));
  return [...stored, ...BUILT_IN_ROLES.filter((r) => !seen.has(r.id)).map(clone)];
}

const strings = (v: unknown): string[] =>
  Array.isArray(v) ? [...new Set(v.filter((s): s is string => typeof s === 'string' && !!s.trim()).map((s) => s.trim()))] : [];
const text = (v: unknown): string => (typeof v === 'string' ? v.trim() : '');

/** Cleans a role list from the UI: unique ids and names (lower-case), built-ins keep their name and fall back to shipped text. */
export function sanitizeTaskRoles(value: unknown): IdeTaskRole[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const out: IdeTaskRole[] = [];
  const ids = new Set<string>();
  const names = new Set<string>();
  for (const entry of value) {
    if (!entry || typeof entry !== 'object') continue;
    const raw = entry as Record<string, unknown>;
    const id = text(raw.id);
    const name = text(raw.name).toLowerCase();
    if (!id || !name || ids.has(id)) continue;
    const shipped = shippedRole(id);
    const effective = shipped?.name ?? name;
    if (names.has(effective)) continue;
    ids.add(id);
    names.add(effective);
    const icon = text(raw.icon);
    const common = {
      writes: Boolean(raw.writes), requiredSkills: strings(raw.requiredSkills), resources: strings(raw.resources), enabled: raw.enabled !== false,
      ...(icon ? { icon } : {}),
    };
    if (shipped) {
      out.push({
        ...shipped, ...common,
        description: text(raw.description) || shipped.description,
        systemPrompt: typeof raw.systemPrompt === 'string' ? raw.systemPrompt : shipped.systemPrompt,
      });
      continue;
    }
    out.push({
      id, name, label: text(raw.label) || name, description: text(raw.description),
      systemPrompt: typeof raw.systemPrompt === 'string' ? raw.systemPrompt : '', ...common,
    });
  }
  return out;
}

/** The roles a new task in `rootProjectId` may use: enabled and not switched off for that repository; the lead always. */
export function resolveRoster(settings: IdeSettings, rootProjectId: string): IdeTaskRole[] {
  const disabled = new Set(settings.taskRolesDisabledByProject?.[rootProjectId] ?? []);
  return seedTaskRoles(settings.taskRoles).filter((r) => r.name === LEAD_ROLE || (r.enabled && !disabled.has(r.id)));
}

/** A task's roster, in the order of its role ids (roles deleted since are skipped). */
export function rosterForTask(settings: IdeSettings, roleIds: string[]): IdeTaskRole[] {
  const byId = new Map(seedTaskRoles(settings.taskRoles).map((r) => [r.id, r]));
  return roleIds.map((id) => byId.get(id)).filter((r): r is IdeTaskRole => !!r);
}

const READ_ONLY_DENIED = ['Edit', 'Write', 'NotebookEdit'];

/** Members run in Claude's auto mode; a role that does not write cannot reach the edit tools at all. */
export function roleLaunchProfile(role: IdeTaskRole): { permissionMode: 'auto'; disallowedTools?: string[] } {
  return role.writes ? { permissionMode: 'auto' } : { permissionMode: 'auto', disallowedTools: [...READ_ONLY_DENIED] };
}

/** `plugin:skill` and `skill` name the same skill. */
export function skillMatches(required: string, seen: string): boolean {
  const a = required.trim().toLowerCase();
  const b = seen.trim().toLowerCase();
  if (!a || !b) return false;
  if (a === b) return true;
  const tail = (v: string) => v.slice(v.lastIndexOf(':') + 1);
  return tail(a) === tail(b);
}

export function missingSkills(m: Pick<IdeTaskMember, 'skillsRequired' | 'skillsSeen'>): string[] {
  return m.skillsRequired.filter((r) => !m.skillsSeen.some((s) => skillMatches(r, s)));
}
