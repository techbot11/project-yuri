// apps/daemon/src/ide/team/prompt.ts
//
// The system-prompt additions a team member and a lead launch with (Claude's --append-system-prompt-file),
// and the frame a routed team message is typed into a member's terminal with. Tool names are the bare MCP
// names (`team_hire`, …); Claude shows them prefixed, which the models handle.

import type { IdeTask, IdeTaskRole } from '@yuri/shared-types';

const FENCE = '─────────────────────────';

export function frameMessage(m: { fromLabel: string; kind: string; body: string; artifacts?: string[] }): string {
  const lines = [`${FENCE} team message ${FENCE}`, `from: ${m.fromLabel}   kind: ${m.kind}`, '', m.body];
  if (m.artifacts?.length) lines.push('', `files: ${m.artifacts.join(', ')}`);
  lines.push(`${FENCE}──────────────${FENCE}`);
  return lines.join('\n');
}

function rosterSection(roster: IdeTaskRole[], exclude: string): string {
  const hireable = roster.filter((r) => r.id !== exclude);
  if (!hireable.length) return '## Who you may hire\n\nNobody — this task has no other roles available.';
  return `## Who you may hire

These are the ONLY roles anyone on this task may hire. \`team_hire\` rejects
anything else — you cannot invent a role, and you cannot change a role's
prompt, permissions or obligations.

${hireable.map((r) => `- \`${r.name}\`${r.writes ? ' (edits files)' : ' (read-only)'} — ${r.description}`).join('\n')}`;
}

function sharedProtocol(task: IdeTask): string {
  const gate = task.approvalMode === 'gated'
    ? `This task is GATED. Before anything irreversible — committing, pushing,
deleting — call \`team_request_gate\` with an honest summary and wait. The call
returns the human's decision. Respect a rejection: do what the note says
instead of retrying the same thing.`
    : `This task runs AUTONOMOUSLY. \`team_request_gate\` returns immediately
with an approval, so you may still call it at a genuine decision point, but
nothing will block waiting for a human.`;
  return `## You are on a team

This session is one member of a team working on a single task. You are not
alone in this repository and you are not talking to a human directly — Yuri IDE
routes messages between members.

Coordinate ONLY through the team tools. Do not assume a teammate can see your
terminal; they cannot. Anything you do not send is something nobody knows.

- \`team_message\` — send another member a question, an answer, or a handoff.
- \`team_report\` — tell whoever you report to how it is going. Use kind
  'progress' as you go, 'result' when your charter is done, and 'blocked' when
  you genuinely cannot continue.
- \`team_roster\` — see who else is on the team and what state they are in.
- \`team_interrupt\` — stop a teammate mid-turn when they are heading somewhere
  you already know is wrong, or working on something that just became
  irrelevant. You must say why; that reason is all they are told. It is not for
  hurrying someone along.
- \`team_hire\` — bring someone on yourself. You do not have to go through the
  lead: if you need a builder to act on what you found, hire one. They report
  to you, and you release them with \`team_dismiss\` when they are done.

If a teammate asks you something, answer it. They are blocked on you until
you do.

${gate}`;
}

function skillObligation(skills: string[]): string {
  if (!skills.length) return '';
  const one = skills.length === 1;
  return `## Required for your role

You must invoke ${one ? 'this skill' : 'these skills'} during
this task: ${skills.map((s) => `\`${s}\``).join(', ')}.

This is checked. If you finish without having used ${one ? 'it' : 'them'}, your work is flagged as incomplete and the lead is told.`;
}

function resourceObligation(resources: string[]): string {
  if (!resources.length) return '';
  return `## Read these first

Before you start, read:
${resources.map((r) => `- ${r}`).join('\n')}

They describe how this repository expects work like yours to be done.`;
}

const join = (parts: string[]): string => parts.filter((p) => p.trim()).join('\n\n');

export function buildMemberPrompt(i: { task: IdeTask; spec: IdeTaskRole; roster: IdeTaskRole[]; charter: string; reportsToLabel: string }): string {
  return join([
    i.spec.systemPrompt,
    sharedProtocol(i.task),
    rosterSection(i.roster, i.spec.id),
    `## This task

${i.task.brief}

## Your charter

${i.charter}

You report to **${i.reportsToLabel}**.`,
    `## You share this checkout

Every member of this team works in the same working copy. Someone else may be
editing while you are. Stay inside your charter, do not revert or "tidy" work
you did not do, and if you need a file another member owns, ask them rather
than editing it yourself.`,
    skillObligation(i.spec.requiredSkills),
    resourceObligation(i.spec.resources),
  ]);
}

export function buildLeadPrompt(i: { task: IdeTask; spec: IdeTaskRole; roster: IdeTaskRole[]; harness: string; maxMembers: number }): string {
  return join([
    i.spec.systemPrompt,
    sharedProtocol(i.task),
    rosterSection(i.roster, i.spec.id),
    `## This task

${i.task.brief}

## Running the team

What you decide is WHICH roles the work needs and HOW MANY of each. Members you
hire can hire in turn — an architect that needs a builder does not have to come
back to you — so watch the roster rather than assuming you made it.

The team can reach ${i.maxMembers} members in total, including you.

**This task needs at least 2 roles, counting you.** You must
hire at least one teammate — \`team_finish\` is refused while you are the only
role that took part. Plan for that from the start rather than discovering it at
the end.

Give each hire a charter specific enough to act on without asking you what you
meant. Two members that would edit the same files should be one member.

Name a hire for the WORK, not for its role. Every surface already shows the
role beside the name, so "Builder · api middleware" reads as "Builder Builder
api middleware". Call it "api middleware", "hooks ordering", "lint config" —
the part that says which one of them this is.

## Finishing

When the work is done, call \`team_finish\` with an honest summary: what was
done, what was not, and anything the user needs to decide. Members you have not
dismissed are released for you.`,
    i.harness,
    skillObligation(i.spec.requiredSkills),
    resourceObligation(i.spec.resources),
  ]);
}
