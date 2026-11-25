// apps/daemon/src/ide/team/team-tools.ts
//
// The team tools a task member's session sees (listed only to members): hire, message, report, interrupt,
// roster, dismiss, request a gate, finish. The caller's member row comes from its session, never from an
// argument; every target member must be on the caller's own task.

import type { IdeTask, IdeTaskMember } from '@yuri/shared-types';
import type { ControlTool, ToolCtx } from '../control/dispatch';
import { fail, requireStr, str } from '../control/scope';
import { memberLabel, type TeamOrchestrator } from './orchestrator';
import { LEAD_ROLE, missingSkills } from './roles';

const files = (v: unknown): string[] | undefined => (Array.isArray(v) ? v.filter((a): a is string => typeof a === 'string').slice(0, 40) : undefined);

export function buildTeamTools(orch: TeamOrchestrator): ControlTool[] {
  const caller = (ctx: ToolCtx): { task: IdeTask; me: IdeTaskMember } => {
    const me = ctx.svc.store().memberForSession(ctx.scope.caller.id);
    const task = me ? ctx.svc.store().getTask(me.taskId) : null;
    if (!me || !task || me.state === 'dismissed') fail('You are not part of a task team, so the team tools do not apply to this session.');
    return { task: task!, me: me! };
  };
  const memberById = (ctx: ToolCtx, task: IdeTask, id: string): IdeTaskMember =>
    ctx.svc.store().membersOfTask(task.id).find((m) => m.id === id) ?? fail(`No member "${id}" on this team. Use team_roster to see who there is.`);

  return [
    {
      name: 'team_hire',
      description: "Hire a teammate. Any member can — an architect that needs a builder, a tester that needs someone to fix what it found. The new member reports to YOU and starts work immediately. You may only hire a role from this task's roster; the role decides its own prompt, permissions and obligations, you decide which role and what its charter is.",
      inputSchema: {
        type: 'object',
        properties: {
          role: { type: 'string', description: 'Role to hire, by name (e.g. "builder"). Must be one of the roles named in your instructions.' },
          title: { type: 'string', description: 'Short name for this member, shown in the IDE. Name it for the WORK, not the role — the role is displayed beside it already. Good: "api middleware". Bad: "Builder · api middleware".' },
          charter: { type: 'string', description: 'What this member is being hired to do. Specific enough that it can start without asking you what you meant.' },
          reportsTo: { type: 'string', description: 'Member id it reports to. Defaults to you.' },
        },
        required: ['role', 'title', 'charter'],
      },
      run: async (args, ctx) => {
        const { task, me } = caller(ctx);
        const m = await orch.hire({ taskId: task.id, byMemberId: me.id, role: requireStr(args, 'role'), title: requireStr(args, 'title'), charter: requireStr(args, 'charter'), ...(str(args, 'reportsTo') ? { reportsTo: str(args, 'reportsTo') } : {}) });
        return { ok: true, memberId: m.id, role: m.role, title: m.title };
      },
    },
    {
      name: 'team_message',
      description: 'Send another member a message. This is the only way to reach a teammate — they cannot see your terminal. Use it to ask a question, answer one, or hand work over.',
      inputSchema: {
        type: 'object',
        properties: {
          to: { type: 'string', description: 'Member id, from team_roster.' },
          kind: { type: 'string', enum: ['question', 'answer', 'handoff', 'note'], description: 'What kind of message this is.' },
          body: { type: 'string', description: 'What you want to say.' },
          artifacts: { type: 'array', items: { type: 'string' }, description: 'Files this message is about, repo-relative.' },
        },
        required: ['to', 'body'],
      },
      run: (args, ctx) => {
        const { task, me } = caller(ctx);
        const target = memberById(ctx, task, requireStr(args, 'to'));
        if (target.id === me.id) fail('You cannot message yourself.');
        if (target.state === 'dismissed') fail(`${memberLabel(target)} has already been released.`);
        const kind = str(args, 'kind');
        orch.route({ taskId: task.id, kind: kind === 'question' || kind === 'answer' || kind === 'handoff' ? kind : 'note', from: me, to: target, body: requireStr(args, 'body'), artifacts: files(args.artifacts) });
        return { ok: true, deliveredTo: target.title };
      },
    },
    {
      name: 'team_report',
      description: 'Report to whoever you report to. Use "progress" as you go, "result" when your charter is done, and "blocked" when you genuinely cannot continue without help.',
      inputSchema: {
        type: 'object',
        properties: {
          kind: { type: 'string', enum: ['progress', 'result', 'blocked'], description: 'What kind of report this is.' },
          body: { type: 'string', description: 'What happened. Be concrete — this is the record of your work.' },
          artifacts: { type: 'array', items: { type: 'string' }, description: 'Files you changed or are reporting on, repo-relative.' },
        },
        required: ['kind', 'body'],
      },
      run: (args, ctx) => {
        const { task, me } = caller(ctx);
        const raw = requireStr(args, 'kind');
        const kind = raw === 'result' || raw === 'blocked' ? raw : 'progress';
        const all = ctx.svc.store().membersOfTask(task.id);
        const to = me.reportsTo ? all.find((m) => m.id === me.reportsTo) : all.find((m) => m.role === LEAD_ROLE);
        if (kind === 'result') ctx.svc.store().updateTaskMember(me.id, { state: 'done' });
        else if (kind === 'blocked') ctx.svc.store().updateTaskMember(me.id, { state: 'blocked' });
        ctx.svc.changed();
        orch.route({ taskId: task.id, kind, from: me, ...(to && to.id !== me.id && to.state !== 'dismissed' ? { to } : {}), body: requireStr(args, 'body'), artifacts: files(args.artifacts) });
        const owed = missingSkills(me);
        return { ok: true, reportedTo: to && to.id !== me.id ? to.title : 'the user', ...(owed.length ? { skillsStillRequired: owed } : {}) };
      },
    },
    {
      name: 'team_interrupt',
      description: 'Stop a teammate mid-turn. Use it when they are heading somewhere you already know is wrong, or working on something that just became irrelevant — not to hurry someone along. They are told your reason immediately, so say what they should do instead.',
      inputSchema: {
        type: 'object',
        properties: { memberId: { type: 'string', description: 'Member id, from team_roster.' }, reason: { type: 'string', description: 'Why you stopped them and what to do instead. They see this and nothing else about the interruption.' } },
        required: ['memberId', 'reason'],
      },
      run: async (args, ctx) => {
        const { task, me } = caller(ctx);
        const target = memberById(ctx, task, requireStr(args, 'memberId'));
        await orch.interrupt({ taskId: task.id, memberId: target.id, byMemberId: me.id, reason: requireStr(args, 'reason') });
        return { ok: true, interrupted: target.title };
      },
    },
    {
      name: 'team_roster',
      description: 'See everyone on this task: who they are, what they were hired to do, and what state they are in. Use this instead of guessing who to talk to.',
      inputSchema: { type: 'object', properties: {} },
      run: async (_args, ctx) => {
        const { task, me } = caller(ctx);
        const live = await ctx.svc.liveIds();
        return {
          task: { title: task.title, status: task.status, approvalMode: task.approvalMode },
          members: ctx.svc.store().membersOfTask(task.id).map((m) => {
            const st = ctx.svc.status(m.sessionId);
            const alive = live.has(m.sessionId);
            return {
              memberId: m.id, role: m.role, title: m.title, charter: m.charter, state: m.state, writes: m.writes, reportsTo: m.reportsTo, isYou: m.id === me.id,
              status: { alive, working: alive && !!st?.working, awaitingInput: alive && !!st?.awaitingInput, tool: alive ? st?.tool ?? null : null },
            };
          }),
        };
      },
    },
    {
      name: 'team_dismiss',
      description: 'Release a teammate whose work is done. You can release anyone who reports to you; the lead can release anyone. Their session is closed; their report stays on the record.',
      inputSchema: { type: 'object', properties: { memberId: { type: 'string', description: 'Member id, from team_roster.' }, reason: { type: 'string', description: 'Why you are releasing them.' } }, required: ['memberId'] },
      run: async (args, ctx) => {
        const { task, me } = caller(ctx);
        const target = memberById(ctx, task, requireStr(args, 'memberId'));
        if (target.id === me.id) fail('You cannot dismiss yourself. Use team_finish.');
        if (me.role !== LEAD_ROLE && target.reportsTo !== me.id) fail(`${memberLabel(target)} does not report to you. Ask the lead to release them.`);
        await orch.dismiss({ taskId: task.id, memberId: target.id, byMemberId: me.id, ...(str(args, 'reason') ? { reason: str(args, 'reason') } : {}) });
        return { ok: true, dismissed: target.title };
      },
    },
    {
      name: 'team_request_gate',
      description: 'Ask the user to approve going ahead, and WAIT for their answer. Use it before anything irreversible — committing, pushing, deleting. On an autonomous task this returns an approval immediately. Respect a rejection: do what the note says instead of retrying.',
      inputSchema: {
        type: 'object',
        properties: {
          checkpoint: { type: 'string', description: 'Short label for what you are about to do, e.g. "pre-commit".' },
          summary: { type: 'string', description: 'What you are about to do and anything the user should know before saying yes. Be honest about concerns.' },
        },
        required: ['checkpoint', 'summary'],
      },
      run: (args, ctx) => {
        const { task, me } = caller(ctx);
        return orch.requestGate({ taskId: task.id, memberId: me.id, checkpoint: requireStr(args, 'checkpoint'), summary: requireStr(args, 'summary') });
      },
    },
    {
      name: 'team_finish',
      description: 'Close the task. Lead only. Remaining members are released for you. Refused while you are the only role that took part, or while a member still owes a skill its role required.',
      inputSchema: { type: 'object', properties: { summary: { type: 'string', description: 'What was actually done, what was not, and anything the user needs to decide. Be honest — this is what they read.' } }, required: ['summary'] },
      run: async (args, ctx) => {
        const { task, me } = caller(ctx);
        if (me.role !== LEAD_ROLE) fail('Only the task lead can do that. Report to your lead instead.');
        await orch.finish({ taskId: task.id, byMemberId: me.id, summary: requireStr(args, 'summary') });
        return { ok: true, task: task.title };
      },
    },
  ];
}
