// apps/daemon/src/ide/control/tools.ts
//
// The agent control tools for projects, sessions, worktrees and notifications (terminals are in
// terminal-tools.ts, team tools in ../team/team-tools.ts). Every id goes through the caller's scope.
// A session an agent starts nests under it (`parentSessionId`) and is closed with it.

import type { IdeAdapterId, IdeProject, IdeSession, IdeView } from '@yuri/shared-types';
import { listBranches } from '../git/git';
import { listWorktrees } from '../git/worktree';
import type { IdeService } from '../service';
import type { ControlTool, ToolCtx } from './dispatch';
import { relocateClaudeTranscript } from './relocate';
import { fail, inScope, outputLimit, requireStr, scopedProject, scopedSession, str } from './scope';

export const MAX_AGENT_SESSIONS = 16;
const MOVE_POLL_MS = 5_000;
const MOVE_SETTLE_MS = 750;
const MOVE_MAX_WAIT_MS = 10 * 60_000;
const ESC = '\x1b';
const LIVE_TASK = new Set(['composing', 'running', 'awaiting-approval', 'paused']);
const noArgs = { type: 'object', properties: {} };
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const oneLine = (t: string) => t.replace(/\s*[\r\n]+\s*/g, ' ').trim();

/** Only a model or effort may be passed to a spawned CLI: any other flag could widen what it may do. */
export function safeExtraArgs(raw: string | undefined): string | null {
  if (!raw?.trim()) return null;
  const parts = raw.trim().split(/\s+/);
  const out: string[] = [];
  for (let i = 0; i < parts.length; i++) {
    let [flag, value] = parts[i]!.split('=', 2) as [string, string | undefined];
    if (value === undefined) value = parts[++i];
    if ((flag !== '--model' && flag !== '--effort') || !value || !/^[A-Za-z0-9][A-Za-z0-9._:[\]-]{0,79}$/.test(value)) {
      fail('Only --model and --effort may be passed to a new session.');
    }
    out.push(flag, value!);
  }
  return out.join(' ');
}

async function sessionView(svc: IdeService, s: IdeSession, projects: IdeProject[], live: ReadonlySet<string>) {
  const project = projects.find((p) => p.id === s.projectId);
  const running = svc.isRunning(s, live);
  const st = svc.status(s.id);
  return {
    sessionId: s.id, name: s.name, projectId: s.projectId, projectName: project?.name ?? 'unknown',
    ...(project?.worktreeBranch ? { worktreeBranch: project.worktreeBranch } : {}),
    adapterId: s.adapterId, view: s.view, parentSessionId: s.parentSessionId, createdBy: s.createdBy,
    status: { alive: running, working: running && !!st?.working, awaitingInput: running && !!st?.awaitingInput, tool: running ? st?.tool ?? null : null },
  };
}

function descendants(sessions: IdeSession[], id: string): IdeSession[] {
  const out: IdeSession[] = [];
  const walk = (parent: string) => { for (const s of sessions) if (s.parentSessionId === parent) { out.push(s); walk(s.id); } };
  walk(id);
  return out;
}

const transcriptText = (items: { kind: string; text?: string; tool?: string; output?: string }[]): string =>
  items.map((i) => (i.kind === 'tool' ? `[tool ${i.tool ?? ''}] ${i.text ?? ''}` : i.kind === 'tool_result' ? `[result] ${i.output ?? i.text ?? ''}` : `${i.kind}: ${i.text ?? ''}`)).join('\n');

async function promptSession(svc: IdeService, s: IdeSession, text: string, firstTurn: boolean): Promise<void> {
  if (s.view === 'chat') await svc.send(s.id, text);
  else if (firstTurn) await svc.deliver(s.id, text, 'first');
  else await svc.ptySubmit(s.id, text);
}

/** Waits for the session's turn to end, then restarts it in `target` on the same conversation. */
async function carryOutMove(svc: IdeService, sessionId: string, target: IdeProject, instruction: string | undefined): Promise<void> {
  const deadline = Date.now() + MOVE_MAX_WAIT_MS;
  while (Date.now() < deadline) {
    const st = svc.status(sessionId);
    if (!st || (!st.working && !st.awaitingInput)) break;
    await sleep(MOVE_POLL_MS);
  }
  await sleep(MOVE_SETTLE_MS);
  const s = svc.session(sessionId);
  if (!s) return;
  await svc.stopForMove(s);
  const moved = !!s.resumeId && relocateClaudeTranscript(s.cwd, target.path, s.resumeId);
  if (moved) { svc.store().moveSession(s.id, target.id, target.path); svc.changed(); }
  const now = svc.session(sessionId);
  if (!now) return;
  await svc.open(now);
  const where = target.worktreeBranch ? `${target.path} (branch ${target.worktreeBranch})` : target.path;
  await promptSession(svc, now, moved
    ? `This session has been moved: you are now running in ${where}. Paths from before the move point at the previous checkout. ${instruction ? oneLine(instruction) : 'Continue the work from here.'}`
    : `The move to ${where} could not be completed, so this session was restarted where it was.`, true);
}

export function buildSessionTools(): ControlTool[] {
  const pendingMoves = new Set<string>();
  const live = (ctx: ToolCtx) => ctx.svc.liveIds();
  const liveAgentSessions = (ctx: ToolCtx, l: ReadonlySet<string>) =>
    ctx.svc.state().sessions.filter((s) => s.createdBy === 'agent' && inScope(ctx.scope, s.projectId) && ctx.svc.isRunning(s, l)).length;
  const session = (ctx: ToolCtx, id: string) => scopedSession(ctx.svc.state(), ctx.scope, id);

  return [
    {
      name: 'list_projects',
      description: 'List the projects you can reach: the repo this session belongs to and every git worktree linked to it. Returns each project id, name, absolute path, and (for worktrees) the branch checked out in it.',
      inputSchema: noArgs,
      run: (_a, { scope }) => scope.projects.map((p) => ({
        projectId: p.id, name: p.name, path: p.path, isWorktree: !!p.parentProjectId,
        ...(p.worktreeBranch ? { worktreeBranch: p.worktreeBranch } : {}), isCallerProject: p.id === scope.callerProject.id,
      })),
    },
    {
      name: 'list_sessions',
      description: 'List agent sessions in this project tree with their live status: whether each one is working, blocked waiting for a human, and which tool it is running. Use awaitingInput to find sessions that will not progress on their own.',
      inputSchema: { type: 'object', properties: { projectId: { type: 'string', description: 'Limit to one project or worktree. Omit for the whole tree.' } } },
      run: async (args, ctx) => {
        const filter = str(args, 'projectId');
        if (filter) scopedProject(ctx.scope, filter);
        const l = await live(ctx);
        const rows = ctx.svc.state().sessions.filter((s) => s.adapterId !== 'plain' && !s.archivedAt && inScope(ctx.scope, s.projectId) && (!filter || s.projectId === filter));
        return Promise.all(rows.map(async (s) => ({ ...(await sessionView(ctx.svc, s, ctx.scope.projects, l)), isCaller: s.id === ctx.scope.caller.id })));
      },
    },
    {
      name: 'read_session_output',
      description: "Read the tail of another session's output: its terminal text (raw, including ANSI escapes) for a terminal session, or its transcript for a chat session. Use it to check on progress or diagnose a stuck session.",
      inputSchema: { type: 'object', properties: { sessionId: { type: 'string', description: 'Session to read.' }, maxChars: { type: 'number', description: 'How many trailing characters to return. Default 4000, max 100000.' } }, required: ['sessionId'] },
      run: async (args, ctx) => {
        const s = session(ctx, requireStr(args, 'sessionId'));
        const limit = outputLimit(args.maxChars);
        const text = s.view === 'chat' ? transcriptText(await ctx.svc.chatItems(s)) : await ctx.svc.replay(s.id);
        if (text === null) return { sessionId: s.id, output: '', note: 'This session has no terminal yet — it was never started.' };
        return { sessionId: s.id, output: text.slice(-limit), truncated: text.length > limit };
      },
    },
    {
      name: 'list_worktrees',
      description: 'List git worktrees linked to this repo, as git itself reports them (git is the source of truth, not the IDE).',
      inputSchema: noArgs,
      run: (_a, { scope }) => listWorktrees(scope.root.path),
    },
    {
      name: 'create_worktree',
      description: 'Create a git worktree for a branch and register it as a project you can spawn sessions in. Use this to give a parallel line of work its own checkout instead of switching branches under a running session. An existing branch is checked out; a new one is created from the current HEAD. The repo\'s worktree setup script, if any, runs in a terminal the user can watch.',
      inputSchema: { type: 'object', properties: { branch: { type: 'string', description: 'Branch to check out in the worktree.' } }, required: ['branch'] },
      run: async (args, { scope, svc }) => {
        const branch = requireStr(args, 'branch');
        if (branch.startsWith('-')) fail('That is not a branch name.');
        const exists = (await listBranches(scope.root.path).catch(() => null))?.local.includes(branch) ?? false;
        const r = await svc.createWorktree(scope.root.id, { branch, newBranch: !exists });
        if (r.setupCommand) await svc.createTerminal({ projectId: r.project.id, name: 'Worktree setup', command: r.setupCommand }).catch(() => {});
        return { ok: true, branch: r.project.worktreeBranch ?? branch, path: r.project.path, projectId: r.project.id, createdBranch: !exists };
      },
    },
    {
      name: 'remove_worktree',
      description: 'Remove a git worktree and its project. Sessions still open in it are closed first; the repo\'s cleanup script runs before removal. Refuses the root repo and a worktree with uncommitted changes.',
      inputSchema: { type: 'object', properties: { projectId: { type: 'string', description: 'The worktree project to remove.' } }, required: ['projectId'] },
      run: async (args, { scope, svc }) => {
        const p = scopedProject(scope, requireStr(args, 'projectId'));
        if (!p.parentProjectId) fail('That is the root repo, not a worktree. Only worktrees can be removed.');
        if (p.id === scope.callerProject.id) fail('You are running inside that worktree. Ask from a session outside it.');
        if (svc.state().taskMembers.some((m) => m.projectId === p.id && m.state !== 'dismissed')) fail('A task team is working in that worktree.');
        await svc.removeWorktreeProject(p.id, false);
        return { ok: true, removed: p.path };
      },
    },
    {
      name: 'spawn_session',
      description: 'Start a new agent session in this project tree and optionally give it a first prompt. The new session is your sub-session: it appears nested under you in the IDE, and it is closed when you are closed. Use it to parallelise independent work, not to split one task you could do yourself.',
      inputSchema: {
        type: 'object',
        properties: {
          projectId: { type: 'string', description: 'Project or worktree to run in. Defaults to your own. Use create_worktree first if the work needs its own branch.' },
          name: { type: 'string', description: 'Name for the session, shown in the IDE.' },
          prompt: { type: 'string', description: 'First prompt to send once the agent is up. Omit to leave the session idle.' },
          adapterId: { type: 'string', enum: ['claude', 'opencode'], description: 'Agent to run. Defaults to the one you are running under.' },
          extraArgs: { type: 'string', description: 'Only "--model <id>" and/or "--effort <level>", e.g. "--model sonnet".' },
        },
      },
      run: async (args, ctx) => {
        const { scope, svc } = ctx;
        const project = scopedProject(scope, args.projectId);
        const l = await live(ctx);
        const n = liveAgentSessions(ctx, l);
        if (n >= MAX_AGENT_SESSIONS) fail(`This project already has ${n} agent-started sessions running, which is the limit. Close some with close_session before starting more.`);
        const requested = str(args, 'adapterId');
        if (requested && requested !== 'claude' && requested !== 'opencode') fail('adapterId must be "claude" or "opencode".');
        const adapterId = (requested ?? (scope.caller.adapterId === 'plain' ? 'claude' : scope.caller.adapterId)) as IdeAdapterId;
        const view: IdeView = scope.caller.view === 'chat' ? 'chat' : 'terminal';
        const extraArgs = adapterId === 'claude' && view === 'terminal' ? safeExtraArgs(str(args, 'extraArgs')) : null;
        const s = await svc.startSession({ projectId: project.id, adapterId, view, name: str(args, 'name'), parentSessionId: scope.caller.id, createdBy: 'agent', extraArgs });
        const prompt = str(args, 'prompt');
        if (prompt) await promptSession(svc, svc.session(s.id) ?? s, prompt, true);
        return { ok: true, sessionId: s.id, name: s.name, projectId: project.id, promptSent: !!prompt };
      },
    },
    {
      name: 'send_prompt',
      description: "Type a prompt into another session and submit it. If the user is part-way through typing there, it is delivered around their draft, never merged into it. The call returns straight away — poll list_sessions or read_session_output to see what came of it.",
      inputSchema: { type: 'object', properties: { sessionId: { type: 'string', description: 'Session to send to.' }, prompt: { type: 'string', description: 'Text to send.' } }, required: ['sessionId', 'prompt'] },
      run: async (args, ctx) => {
        const s = session(ctx, requireStr(args, 'sessionId'));
        if (s.id === ctx.scope.caller.id) fail('You cannot send a prompt to yourself.');
        if (s.view === 'terminal' && !ctx.svc.isRunning(s, await live(ctx))) fail(`Session "${s.name}" has no running terminal.`);
        await promptSession(ctx.svc, s, requireStr(args, 'prompt'), false);
        return { ok: true, sessionId: s.id };
      },
    },
    {
      name: 'interrupt_session',
      description: 'Interrupt what another session is doing, as if a human pressed Escape. Leaves the session running and ready for a new prompt.',
      inputSchema: { type: 'object', properties: { sessionId: { type: 'string', description: 'Session to interrupt.' } }, required: ['sessionId'] },
      run: async (args, ctx) => {
        const s = session(ctx, requireStr(args, 'sessionId'));
        if (s.id === ctx.scope.caller.id) fail('You cannot interrupt yourself.');
        if (s.view === 'chat') await ctx.svc.interrupt(s.id);
        else {
          if (!ctx.svc.isRunning(s, await live(ctx))) fail(`Session "${s.name}" has no running terminal.`);
          await ctx.svc.ptyWrite(s.id, ESC);
        }
        return { ok: true, sessionId: s.id };
      },
    },
    {
      name: 'close_session',
      description: 'Close a session and every sub-session under it, stopping their agents. Use this to clean up work you started once you have collected its result.',
      inputSchema: { type: 'object', properties: { sessionId: { type: 'string', description: 'Session to close.' } }, required: ['sessionId'] },
      run: async (args, ctx) => {
        const s = session(ctx, requireStr(args, 'sessionId'));
        if (s.id === ctx.scope.caller.id) fail('You cannot close yourself. Just finish your turn.');
        const all = ctx.svc.state().sessions;
        const doomed = [...descendants(all, s.id), s];
        if (doomed.some((d) => d.id === ctx.scope.caller.id)) fail('That session contains you, so it cannot be closed from here.');
        if (doomed.some((d) => { const m = ctx.svc.store().memberForSession(d.id); return !!m && m.state !== 'dismissed'; })) {
          fail('That session is on a task team. Use team_dismiss, or ask its lead.');
        }
        for (const d of doomed) await ctx.svc.removeSession(d.id);
        return { ok: true, closed: doomed.map((d) => d.id) };
      },
    },
    {
      name: 'move_session',
      description: "Move a session — by default your own — into another project or worktree in this tree, keeping its conversation (Claude Code sessions only). Use create_worktree first, then this, when work you have already started needs its own checkout. The move happens when the session's current turn ends: it is restarted in the new folder on the same conversation and prompted to continue. If you are moving yourself, end your turn straight after calling this.",
      inputSchema: {
        type: 'object',
        properties: {
          projectId: { type: 'string', description: 'Project or worktree to move into (see list_projects).' },
          sessionId: { type: 'string', description: 'Session to move. Defaults to your own.' },
          prompt: { type: 'string', description: 'What the session should do once it is running in the new place. Defaults to continuing the work.' },
        },
        required: ['projectId'],
      },
      run: async (args, ctx) => {
        const s = session(ctx, str(args, 'sessionId') ?? ctx.scope.caller.id);
        const target = scopedProject(ctx.scope, requireStr(args, 'projectId'));
        const self = s.id === ctx.scope.caller.id;
        if (s.projectId === target.id) fail(`${self ? 'You are' : `Session "${s.name}" is`} already in "${target.name}".`);
        if (ctx.svc.store().memberForSession(s.id)) fail('That session is on a task team, so where it works is fixed by its task.');
        if (pendingMoves.has(s.id)) fail('That session is already being moved.');
        if (s.adapterId !== 'claude') fail('Only Claude Code sessions can carry a conversation to another folder. Use spawn_session to start a new session there instead.');
        if (!s.resumeId) fail('That session has no conversation to carry over yet. Use spawn_session instead.');
        if (!ctx.svc.isRunning(s, await live(ctx))) {
          if (!relocateClaudeTranscript(s.cwd, target.path, s.resumeId!)) fail("That session's conversation could not be moved.");
          ctx.svc.store().moveSession(s.id, target.id, target.path);
          ctx.svc.changed();
          return { ok: true, sessionId: s.id, projectId: target.id, moved: true };
        }
        pendingMoves.add(s.id);
        void carryOutMove(ctx.svc, s.id, target, str(args, 'prompt')).catch((e) => console.error('[ide control] move_session failed', e)).finally(() => pendingMoves.delete(s.id));
        return {
          ok: true, sessionId: s.id, projectId: target.id, moved: false, scheduled: true,
          note: self ? `End your turn now. You will be restarted in ${target.path} with this conversation and prompted to continue.` : 'The session will move when its current turn ends, then be prompted to continue.',
        };
      },
    },
    {
      name: 'rename_session',
      description: 'Rename a session in the IDE. Useful for labelling sub-sessions with what they are working on, so a human scanning the sidebar can tell them apart.',
      inputSchema: { type: 'object', properties: { sessionId: { type: 'string', description: 'Session to rename. Defaults to your own.' }, name: { type: 'string', description: 'New name.' } }, required: ['name'] },
      run: (args, ctx) => {
        const s = session(ctx, str(args, 'sessionId') ?? ctx.scope.caller.id);
        ctx.svc.renameSession(s.id, requireStr(args, 'name').slice(0, 120));
        return { ok: true, sessionId: s.id };
      },
    },
    {
      name: 'notify_user',
      description: 'Send the user a desktop notification. Use it when you need a human and cannot continue — not to report routine progress, which they can already see in the IDE.',
      inputSchema: { type: 'object', properties: { message: { type: 'string', description: 'What you need from them. One line.' } }, required: ['message'] },
      run: (args, { scope, svc }) => {
        const message = oneLine(requireStr(args, 'message')).slice(0, 300);
        const member = svc.store().memberForSession(scope.caller.id);
        const task = member ? svc.store().getTask(member.taskId) : null;
        if (task && LIVE_TASK.has(task.status) && task.leadSessionId !== scope.caller.id) {
          return { ok: true, delivered: false, reason: 'You are on a task team, so the user is not watching you directly. Tell your lead with team_report, or call team_request_gate if you genuinely cannot continue without a human.' };
        }
        const delivered = svc.notify(scope.caller.name, message);
        return { ok: true, delivered, ...(delivered ? {} : { reason: 'No Yuri window could show it.' }) };
      },
    },
  ];
}
