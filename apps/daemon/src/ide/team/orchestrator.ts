// apps/daemon/src/ide/team/orchestrator.ts
//
// Yuri IDE team mode: a task is a lead session (the orchestrator role) that hires member sessions from
// the task's roster, routes messages between them, asks the user at gates, and finishes with a summary.
// Every member is a Claude Code terminal-view session in the task's project, launched with its role's
// prompt and permission limits; messages are typed into a member's terminal once its turn has settled
// (the session host does the waiting, so it survives a daemon restart). All state is in the store; gate
// waiters are in memory, and a gate call the host replays after a restart re-attaches to its open gate.

import type { IdeApprovalMode, IdeSession, IdeTask, IdeTaskGate, IdeTaskMember, IdeTaskMessageKind } from '@yuri/shared-types';
import type { IdeService } from '../service';
import { buildHarnessBrief } from './harness';
import type { TaskLog } from './log';
import { buildLeadPrompt, buildMemberPrompt, frameMessage } from './prompt';
import { LEAD_ROLE, missingSkills, resolveRoster, roleLaunchProfile, rosterForTask, skillMatches } from './roles';

export class TeamError extends Error {
  constructor(message: string) { super(message); this.name = 'TeamError'; }
}
const fail = (m: string): never => { throw new TeamError(m); };

export const MAX_TASK_MEMBERS = 8;
export const GATE_TIMEOUT_MS = 6 * 60 * 60_000;
const ESC = '\x1b';
const ENDED = new Set(['done', 'failed', 'cancelled']);
const TERMINAL_STATES = new Set(['done', 'failed', 'dismissed']);
const BLOCKING = new Set(['permission_prompt', 'elicitation_dialog', 'elicitation_url_dialog', 'agent_needs_input']);

export type GateAnswer = { decision: 'approved' | 'rejected'; note?: string };
export interface HookEvent { sessionId: string; name: string; notificationType?: string; skillName?: string }

export const memberLabel = (m?: IdeTaskMember | null): string => (m ? `${m.title} (${m.role})` : 'the user');

export class TeamOrchestrator {
  private readonly gateWaiters = new Map<string, { resolvers: Array<(a: GateAnswer) => void>; timer: NodeJS.Timeout }>();
  private readonly gateTimeoutMs: number;

  constructor(private readonly d: { svc: IdeService; log: TaskLog; harness?: (projectPath: string) => Promise<string>; gateTimeoutMs?: number }) {
    this.gateTimeoutMs = d.gateTimeoutMs ?? GATE_TIMEOUT_MS;
  }

  private get store() { return this.d.svc.store(); }
  private task(id: string): IdeTask { return this.store.getTask(id) ?? fail('That task no longer exists.'); }
  private members(taskId: string): IdeTaskMember[] { return this.store.membersOfTask(taskId); }
  private active(taskId: string): IdeTaskMember[] { return this.members(taskId).filter((m) => m.state !== 'dismissed'); }
  private lead(taskId: string): IdeTaskMember | undefined { return this.members(taskId).find((m) => m.role === LEAD_ROLE); }
  private updateTask(id: string, patch: Partial<Omit<IdeTask, 'id'>>): void { this.store.updateTask(id, patch); this.d.svc.changed(); }
  private updateMember(id: string, patch: Partial<IdeTaskMember>): void { this.store.updateTaskMember(id, patch); this.d.svc.changed(); }

  /** Logs a message; delivers it (framed) into the recipient's terminal once its turn settles, unless `deliver: false`. */
  route(i: { taskId: string; kind: IdeTaskMessageKind; from?: IdeTaskMember; to?: IdeTaskMember; body: string; artifacts?: string[]; deliver?: boolean }): void {
    const m = this.d.log.append({
      taskId: i.taskId, kind: i.kind, ...(i.from ? { from: i.from.id } : {}), ...(i.to ? { to: i.to.id } : {}),
      body: i.body, ...(i.artifacts?.length ? { artifacts: i.artifacts } : {}),
    });
    if (i.deliver === false || !i.to) return;
    const text = frameMessage({ fromLabel: memberLabel(i.from), kind: m.kind, body: m.body, ...(m.artifacts ? { artifacts: m.artifacts } : {}) });
    void this.d.svc.deliver(i.to.sessionId, text, 'settled').catch(() => {});
  }

  private async startMember(o: { task: IdeTask; name: string; parentSessionId?: string | null; roleId: string; role: string; title: string;
    charter: string; reportsTo: string | null; writes: boolean; skills: string[]; systemPrompt: string; disallowedTools?: string[]; readDirs?: string[] }): Promise<{ member: IdeTaskMember; session: IdeSession }> {
    const session = await this.d.svc.startSession({
      projectId: o.task.projectId, adapterId: 'claude', view: 'terminal', name: o.name, parentSessionId: o.parentSessionId ?? null, createdBy: 'agent', open: false,
    });
    const member = this.store.addTaskMember({
      taskId: o.task.id, sessionId: session.id, projectId: o.task.projectId, roleId: o.roleId, role: o.role, title: o.title, charter: o.charter,
      reportsTo: o.reportsTo, writes: o.writes, skillsRequired: [...o.skills], state: 'starting',
      launch: {
        systemPrompt: o.systemPrompt, permissionMode: 'auto', displayName: o.title,
        ...(o.disallowedTools?.length ? { disallowedTools: o.disallowedTools } : {}), ...(o.readDirs?.length ? { readDirs: o.readDirs } : {}),
      },
    });
    try {
      await this.d.svc.open(session);
    } catch (err) {
      this.store.updateTaskMember(member.id, { state: 'failed' });
      throw new TeamError(`${o.title} could not be started: ${err instanceof Error ? err.message : String(err)}`);
    }
    return { member, session };
  }

  async createTask(i: { projectId: string; title: string; brief: string; approvalMode: IdeApprovalMode; roleIds?: string[] }): Promise<IdeTask> {
    const state = this.d.svc.state();
    const project = state.projects.find((p) => p.id === i.projectId) ?? fail('That project no longer exists.');
    if (!i.brief.trim()) fail('Describe what the team should do.');
    if (!this.d.svc.hasAdapter('claude')) fail('Team members run Claude Code, which is not available.');
    const available = resolveRoster(state.settings, project.parentProjectId ?? project.id);
    const requested = i.roleIds?.length ? available.filter((r) => i.roleIds!.includes(r.id) || r.name === LEAD_ROLE) : available;
    if (requested.length < 2) fail('A task needs at least 2 roles, counting the orchestrator. Enable another role in the role library, or turn one back on for this repository.');
    const leadSpec = requested.find((r) => r.name === LEAD_ROLE) ?? fail('The orchestrator role is missing from your role library.');
    const task = this.store.addTask({ projectId: project.id, title: i.title.trim() || 'Untitled task', brief: i.brief.trim(), status: 'composing', approvalMode: i.approvalMode, roleIds: requested.map((r) => r.id) });
    const harness = await (this.d.harness ?? buildHarnessBrief)(project.path).catch(() => '');
    const profile = roleLaunchProfile(leadSpec);
    let lead: { member: IdeTaskMember; session: IdeSession };
    try {
      lead = await this.startMember({
        task, name: 'Lead', roleId: leadSpec.id, role: leadSpec.name, title: 'Lead', charter: task.brief, reportsTo: null, writes: leadSpec.writes,
        skills: leadSpec.requiredSkills, systemPrompt: buildLeadPrompt({ task, spec: leadSpec, roster: requested, harness, maxMembers: MAX_TASK_MEMBERS }),
        ...(profile.disallowedTools ? { disallowedTools: profile.disallowedTools } : {}),
      });
    } catch (err) {
      this.updateTask(task.id, { status: 'failed', endedAt: Date.now(), endedReason: (err as Error).message });
      throw err;
    }
    this.updateTask(task.id, { leadSessionId: lead.session.id, status: 'running' });
    this.route({ taskId: task.id, kind: 'brief', body: task.brief, to: lead.member, deliver: false });
    void this.d.svc.deliver(lead.session.id, ['Start this task.', '', task.brief, '', 'Read enough of the repo to size the work, then hire the team you need.'].join('\n'), 'first').catch(() => {});
    return this.task(task.id);
  }

  async hire(i: { taskId: string; byMemberId: string; role: string; title: string; charter: string; reportsTo?: string }): Promise<IdeTaskMember> {
    let task = this.task(i.taskId);
    if (task.status === 'paused') fail('The task is paused. Wait for the user to resume it.');
    if (ENDED.has(task.status)) {
      this.updateTask(task.id, { status: 'running', endedAt: null, endedReason: null });
      this.route({ taskId: task.id, kind: 'note', body: `Reopened — the lead hired again after the task had ${task.status === 'cancelled' ? 'been cancelled' : 'closed'}.`, deliver: false });
      task = this.task(task.id);
    }
    const settings = this.d.svc.state().settings;
    const hireable = rosterForTask(settings, task.roleIds).filter((r) => r.name !== LEAD_ROLE);
    const spec = hireable.find((r) => r.name === i.role.trim().toLowerCase())
      ?? fail(hireable.length ? `There is no role called "${i.role}" on this team. You may hire: ${hireable.map((r) => r.name).join(', ')}.` : 'This task has no roles you can hire, so it cannot proceed. Report this and finish.');
    const live = this.active(task.id);
    if (live.length >= MAX_TASK_MEMBERS) fail(`This task already has ${live.length} members, which is its limit. Dismiss someone with team_dismiss before hiring again.`);
    const all = this.members(task.id);
    const by = all.find((m) => m.id === i.byMemberId);
    const reportsTo = (i.reportsTo ? all.find((m) => m.id === i.reportsTo && m.state !== 'dismissed') : undefined) ?? by;
    const title = i.title.trim().slice(0, 60) || spec.label;
    const profile = roleLaunchProfile(spec);
    const readDirs = spec.resources.filter((r) => r.endsWith('/'));
    const { member } = await this.startMember({
      task, name: title, parentSessionId: task.leadSessionId, roleId: spec.id, role: spec.name, title, charter: i.charter, reportsTo: reportsTo?.id ?? null,
      writes: spec.writes, skills: spec.requiredSkills,
      systemPrompt: buildMemberPrompt({ task, spec, roster: rosterForTask(settings, task.roleIds), charter: i.charter, reportsToLabel: memberLabel(reportsTo) }),
      ...(profile.disallowedTools ? { disallowedTools: profile.disallowedTools } : {}), ...(readDirs.length ? { readDirs } : {}),
    });
    this.route({ taskId: task.id, kind: 'hire', from: by, to: member, body: `Hired as ${spec.label}. ${i.charter}`, deliver: false });
    const lead = this.lead(task.id);
    if (lead && by && by.id !== lead.id) {
      this.route({ taskId: task.id, kind: 'note', from: by, to: lead, body: `I hired ${title} (${spec.name}) — ${i.charter}\n\nThey report to me. Team is now ${this.members(task.id).length} members.` });
    }
    void this.d.svc.deliver(member.sessionId, ['Begin your charter.', '', i.charter].join('\n'), 'first').catch(() => {});
    this.d.svc.changed();
    return member;
  }

  async interrupt(i: { taskId: string; memberId: string; byMemberId: string; reason: string }): Promise<void> {
    const all = this.members(i.taskId);
    const target = all.find((m) => m.id === i.memberId) ?? fail('No such member on this team.');
    if (target.id === i.byMemberId) fail('You cannot interrupt yourself — just stop and do the other thing.');
    if (target.state === 'dismissed') fail(`${memberLabel(target)} has already been released.`);
    if (!(await this.d.svc.liveIds()).has(target.sessionId)) fail(`${memberLabel(target)} is not running.`);
    await this.d.svc.ptyWrite(target.sessionId, ESC);
    if (target.state === 'working' || target.state === 'blocked') this.updateMember(target.id, { state: 'idle' });
    this.route({ taskId: i.taskId, kind: 'note', from: all.find((m) => m.id === i.byMemberId), to: target, body: `Stopped you mid-turn. ${i.reason}` });
  }

  async dismiss(i: { taskId: string; memberId: string; byMemberId?: string; reason?: string }): Promise<void> {
    const member = this.members(i.taskId).find((m) => m.id === i.memberId) ?? fail('No such member on this team.');
    if (member.state === 'dismissed') return;
    await this.d.svc.removeSession(member.sessionId).catch(() => {});
    this.updateMember(member.id, { state: 'dismissed', dismissedAt: Date.now() });
    const all = this.members(i.taskId);
    const by = i.byMemberId ? all.find((m) => m.id === i.byMemberId) : undefined;
    this.route({ taskId: i.taskId, kind: 'dismiss', from: by, body: `${memberLabel(member)} was released.${i.reason ? ` ${i.reason}` : ''}`, deliver: false });
    const lead = this.lead(i.taskId);
    if (lead && by && by.id !== lead.id) this.route({ taskId: i.taskId, kind: 'note', from: by, to: lead, body: `I released ${memberLabel(member)}.${i.reason ? ` ${i.reason}` : ''}` });
  }

  /** Autonomous tasks approve at once; gated ones wait for the user (6 h, then rejected). An open gate for the same checkpoint is re-used. */
  requestGate(i: { taskId: string; memberId: string; checkpoint: string; summary: string }): Promise<GateAnswer> {
    const task = this.task(i.taskId);
    const member = this.members(task.id).find((m) => m.id === i.memberId);
    const checkpoint = i.checkpoint.trim().slice(0, 80) || 'checkpoint';
    // A call replayed after a restart, or one racing a pause/cancel, must not revive or un-pause the task.
    if (ENDED.has(task.status) || task.status === 'paused') {
      return Promise.resolve({ decision: 'rejected', note: task.status === 'paused' ? 'The task is paused. Stop and wait for the user to resume it.' : 'The task is no longer running. Stop now.' });
    }
    if (task.approvalMode !== 'gated') {
      this.route({ taskId: task.id, kind: 'gate-decision', from: member, body: `${checkpoint}: approved automatically (autonomous task).`, deliver: false });
      return Promise.resolve({ decision: 'approved', note: 'autonomous task' });
    }
    let gate: IdeTaskGate | undefined = this.store.gatesOfTask(task.id).find((g) => !g.decision && g.memberId === i.memberId && g.checkpoint === checkpoint);
    if (!gate) {
      gate = this.store.addTaskGate({ taskId: task.id, memberId: i.memberId, checkpoint, summary: i.summary.trim() });
      this.route({ taskId: task.id, kind: 'gate-request', from: member, body: `${checkpoint}: ${gate.summary}`, deliver: false });
    }
    this.updateTask(task.id, { status: 'awaiting-approval' });
    if (member && member.state !== 'dismissed') this.updateMember(member.id, { state: 'blocked' });
    const g = gate;
    return new Promise((resolve) => {
      const existing = this.gateWaiters.get(g.id);
      if (existing) { existing.resolvers.push(resolve); return; }
      const remaining = Math.max(0, this.gateTimeoutMs - (Date.now() - g.at));
      const timer = setTimeout(() => {
        const w = this.gateWaiters.get(g.id);
        this.gateWaiters.delete(g.id);
        this.store.resolveTaskGate(g.id, 'rejected', 'Timed out waiting for a decision.');
        this.clearAwaiting(g.taskId);
        for (const r of w?.resolvers ?? []) r({ decision: 'rejected', note: 'Nobody answered in time. Do not proceed; report what you were about to do and stop.' });
      }, remaining);
      timer.unref?.();
      this.gateWaiters.set(g.id, { resolvers: [resolve], timer });
    });
  }

  private clearAwaiting(taskId: string): void {
    if (this.store.getTask(taskId)?.status !== 'awaiting-approval') return;
    if (this.store.gatesOfTask(taskId).some((g) => !g.decision)) return;
    this.updateTask(taskId, { status: 'running' });
  }

  resolveGate(i: { gateId: string; decision: 'approved' | 'rejected'; note?: string }): boolean {
    const gate = this.store.resolveTaskGate(i.gateId, i.decision, i.note);
    if (!gate) return false;
    const member = this.members(gate.taskId).find((m) => m.id === gate.memberId);
    this.clearAwaiting(gate.taskId);
    if (member?.state === 'blocked') this.updateMember(member.id, { state: 'working' });
    const note = i.note?.trim();
    this.route({ taskId: gate.taskId, kind: 'gate-decision', to: member, body: `${gate.checkpoint}: ${i.decision}.${note ? ` ${note}` : ''}`, deliver: false });
    const w = this.gateWaiters.get(gate.id);
    if (w) {
      clearTimeout(w.timer);
      this.gateWaiters.delete(gate.id);
      for (const r of w.resolvers) r({ decision: i.decision, ...(note ? { note } : {}) });
    }
    this.d.svc.changed();
    return true;
  }

  private releaseGates(taskId: string, note: string): void {
    for (const g of this.store.gatesOfTask(taskId)) {
      if (g.decision) continue;
      this.store.resolveTaskGate(g.id, 'rejected', note);
      const w = this.gateWaiters.get(g.id);
      if (!w) continue;
      clearTimeout(w.timer);
      this.gateWaiters.delete(g.id);
      for (const r of w.resolvers) r({ decision: 'rejected', note });
    }
  }

  async finish(i: { taskId: string; byMemberId: string; summary: string }): Promise<void> {
    const task = this.task(i.taskId);
    const roles = new Set(this.members(task.id).map((m) => m.role));
    if (roles.size < 2) fail(`This task still has only ${roles.size} role on it. Hire at least one teammate before finishing — that is what makes this a task rather than a single session.`);
    const gaps = this.members(task.id).map((m) => ({ m, missing: missingSkills(m) })).filter((x) => x.missing.length);
    if (gaps.length) {
      fail(`These members have not invoked skills their role requires:\n${gaps.map((g) => `- ${g.m.title} (${g.m.role}): ${g.missing.join(', ')}`).join('\n')}\n\nEither have them invoke what their role requires, or say in your summary why it did not apply — then call team_finish again.`);
    }
    for (const m of this.active(task.id)) if (m.id !== i.byMemberId) await this.dismiss({ taskId: task.id, memberId: m.id, byMemberId: i.byMemberId });
    this.updateTask(task.id, { status: 'done', summary: i.summary.trim(), endedAt: Date.now() });
    this.route({ taskId: task.id, kind: 'result', from: this.members(task.id).find((m) => m.id === i.byMemberId), body: i.summary.trim(), deliver: false });
  }

  async cancel(taskId: string, reason?: string): Promise<void> {
    const task = this.store.getTask(taskId);
    if (!task || task.status === 'cancelled') return;
    this.releaseGates(taskId, 'The task was cancelled. Stop now.');
    const lead = this.lead(taskId);
    for (const m of this.active(taskId)) if (m.id !== lead?.id) await this.dismiss({ taskId, memberId: m.id, reason: 'Task cancelled.' });
    if (lead && lead.state !== 'dismissed' && (await this.d.svc.liveIds()).has(lead.sessionId)) {
      await this.d.svc.ptyWrite(lead.sessionId, ESC).catch(() => {});
      if (lead.state === 'working' || lead.state === 'blocked') this.updateMember(lead.id, { state: 'idle' });
    }
    this.updateTask(taskId, { status: 'cancelled', endedAt: Date.now(), endedReason: reason ?? 'Cancelled by the user.' });
    this.route({ taskId, kind: 'note', body: reason ?? 'Task cancelled by the user.', deliver: false });
  }

  async pause(taskId: string): Promise<void> {
    const task = this.store.getTask(taskId);
    if (!task || task.status !== 'running') return;
    const live = await this.d.svc.liveIds();
    for (const m of this.active(taskId)) if (live.has(m.sessionId)) await this.d.svc.ptyWrite(m.sessionId, ESC).catch(() => {});
    this.updateTask(taskId, { status: 'paused' });
    this.route({ taskId, kind: 'note', body: 'Paused by the user.', deliver: false });
  }

  resume(taskId: string): void {
    const task = this.store.getTask(taskId);
    if (!task || task.status !== 'paused') return;
    this.updateTask(taskId, { status: 'running' });
    this.route({ taskId, kind: 'note', body: 'Resumed by the user.', deliver: false });
    const lead = this.lead(taskId);
    if (lead) void this.d.svc.deliver(lead.sessionId, frameMessage({ fromLabel: 'the user', kind: 'note', body: 'The task was resumed. Pick up where you left off.' }), 'settled').catch(() => {});
  }

  /** Deletes the task and closes every member session; the coordination log stays on disk. */
  async remove(taskId: string): Promise<void> {
    if (!this.store.getTask(taskId)) return;
    await this.cancel(taskId, 'Deleted by the user.');
    for (const m of this.members(taskId)) await this.d.svc.removeSession(m.sessionId).catch(() => {});
    this.store.removeTask(taskId);
    this.d.svc.changed();
  }

  sendUserMessage(i: { taskId: string; memberId: string; body: string }): void {
    const member = this.members(i.taskId).find((m) => m.id === i.memberId) ?? fail('No such member on this team.');
    if (member.state === 'dismissed') fail(`${memberLabel(member)} has already been released.`);
    if (!i.body.trim()) fail('Write something to send.');
    this.route({ taskId: i.taskId, kind: 'user', to: member, body: i.body.trim() });
  }

  /** Member state from Claude's hook events, and skills its role requires that it has now used. */
  onHook(e: HookEvent): void {
    const member = this.store.memberForSession(e.sessionId);
    if (!member) return;
    if (e.skillName && member.skillsRequired.length) {
      const required = member.skillsRequired.find((r) => skillMatches(r, e.skillName!));
      if (required && this.store.markMemberSkillSeen(member.id, required)) this.d.svc.changed();
    }
    if (TERMINAL_STATES.has(member.state)) return;
    const next = e.name === 'SessionStart' ? 'idle'
      : e.name === 'UserPromptSubmit' || e.name === 'PreToolUse' ? 'working'
      : e.name === 'Stop' ? 'idle'
      : e.name === 'StopFailure' ? 'blocked'
      : e.name === 'Notification' && e.notificationType && BLOCKING.has(e.notificationType) ? 'blocked'
      : null;
    if (next && next !== member.state) this.updateMember(member.id, { state: next });
  }

  /** After the session host is (re)attached: tasks whose lead is gone are failed; members not running are idle. */
  reconcile(live: ReadonlySet<string>): void {
    for (const task of this.d.svc.state().tasks) {
      if (ENDED.has(task.status)) continue;
      const lead = this.lead(task.id);
      if (!lead || !live.has(lead.sessionId)) {
        this.releaseGates(task.id, 'The task stopped.');
        this.updateTask(task.id, { status: 'failed', endedAt: Date.now(), endedReason: 'Interrupted — the session host stopped while this task was running.' });
      }
      for (const m of this.members(task.id)) {
        if ((m.state === 'working' || m.state === 'blocked' || m.state === 'starting') && !live.has(m.sessionId)) this.updateMember(m.id, { state: 'idle' });
      }
    }
  }

  /** The task's coordination log, oldest first. */
  messages(taskId: string) { return this.d.log.read(taskId); }

  dispose(): void { for (const w of this.gateWaiters.values()) clearTimeout(w.timer); this.gateWaiters.clear(); }
}
