// apps/daemon/src/ide/team-contract.ts
//
// Phase 4's half of the IDE WS contract (dispatched from ws-contract.ts, answered by `ide_result`): team
// tasks and the role library. Tasks, members and gates reach the UI inside `ide_state`; each coordination
// message is broadcast as `ide_task_message` when it is written.
//
// UI → daemon:
//   ide_tasks_create {projectId, title, brief, approvalMode, roleIds?, rememberForProject?} → {task}
//   ide_tasks_cancel {taskId, reason?} · ide_tasks_delete|pause|resume {taskId} · ide_tasks_messages {taskId} → IdeTaskMessage[]
//   ide_tasks_send {taskId, memberId, body} · ide_tasks_resolve_gate {gateId, decision, note?} (fails once answered)
//   ide_roles_update {taskRoles?, taskRolesDisabledByProject?} · ide_roles_reset {roleId} (a built-in back to shipped)

import type { IdeApprovalMode, IdeTaskMessage } from '@yuri/shared-types';
import { IdeError, type IdeService } from './service';
import { sanitizeTaskRoles, seedTaskRoles, shippedRole } from './team/roles';

export const TEAM_TYPES: ReadonlySet<string> = new Set([
  'ide_tasks_create', 'ide_tasks_cancel', 'ide_tasks_delete', 'ide_tasks_pause', 'ide_tasks_resume', 'ide_tasks_messages',
  'ide_tasks_send', 'ide_tasks_resolve_gate', 'ide_roles_update', 'ide_roles_reset',
]);

const str = (v: unknown): string => (typeof v === 'string' ? v : '');
const strings = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []);

function sanitizeDisables(v: unknown): Record<string, string[]> | null {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return null;
  const out: Record<string, string[]> = {};
  for (const [k, ids] of Object.entries(v)) { const list = [...new Set(strings(ids))]; if (k && list.length) out[k] = list; }
  return out;
}

export async function teamRequest(svc: IdeService, p: any): Promise<unknown> {
  const team = svc.team;
  if (!team) throw new IdeError('bad_request', 'Team mode is not available.');
  switch (p.type as string) {
    case 'ide_tasks_create': {
      const approvalMode = p.approvalMode as IdeApprovalMode;
      if (approvalMode !== 'gated' && approvalMode !== 'autonomous') throw new IdeError('bad_request', 'approvalMode must be gated or autonomous');
      const roleIds = Array.isArray(p.roleIds) ? strings(p.roleIds) : undefined;
      const project = svc.state().projects.find((x) => x.id === str(p.projectId));
      if (!project) throw new IdeError('not_found', 'Project not found');
      if (p.rememberForProject === true && roleIds) {
        // Remember which roles were left out for this repository (the next New Task starts from them).
        const settings = svc.state().settings;
        const chosen = new Set(roleIds);
        const off = seedTaskRoles(settings.taskRoles).filter((r) => r.enabled && !chosen.has(r.id) && r.name !== 'orchestrator').map((r) => r.id);
        svc.store().updateSettings({ taskRolesDisabledByProject: { ...settings.taskRolesDisabledByProject, [project.parentProjectId ?? project.id]: off } });
      }
      const task = await team.createTask({ projectId: project.id, title: str(p.title), brief: str(p.brief), approvalMode, ...(roleIds ? { roleIds } : {}) });
      return { task };
    }
    case 'ide_tasks_cancel': await team.cancel(str(p.taskId), str(p.reason) || undefined); return null;
    case 'ide_tasks_delete': await team.remove(str(p.taskId)); return null;
    case 'ide_tasks_pause': await team.pause(str(p.taskId)); return null;
    case 'ide_tasks_resume': team.resume(str(p.taskId)); return null;
    case 'ide_tasks_messages': return (await team.messages(str(p.taskId))) as IdeTaskMessage[];
    case 'ide_tasks_send': team.sendUserMessage({ taskId: str(p.taskId), memberId: str(p.memberId), body: str(p.body) }); return null;
    case 'ide_tasks_resolve_gate': {
      if (p.decision !== 'approved' && p.decision !== 'rejected') throw new IdeError('bad_request', 'decision must be approved or rejected');
      if (!team.resolveGate({ gateId: str(p.gateId), decision: p.decision, ...(str(p.note) ? { note: str(p.note).slice(0, 2000) } : {}) })) {
        throw new IdeError('bad_request', 'That approval has already been answered.');
      }
      return null;
    }
    case 'ide_roles_update': {
      const patch: Record<string, unknown> = {};
      const roles = sanitizeTaskRoles(p.taskRoles);
      if (roles) patch.taskRoles = seedTaskRoles(roles);
      const off = sanitizeDisables(p.taskRolesDisabledByProject);
      if (off) patch.taskRolesDisabledByProject = off;
      svc.store().updateSettings(patch);
      svc.changed();
      return { taskRoles: svc.state().settings.taskRoles };
    }
    case 'ide_roles_reset': {
      const shipped = shippedRole(str(p.roleId));
      if (!shipped) throw new IdeError('bad_request', 'Only a built-in role can be restored.');
      const roles = seedTaskRoles(svc.state().settings.taskRoles).map((r) => (r.id === shipped.id ? { ...shipped, requiredSkills: [], resources: [] } : r));
      svc.store().updateSettings({ taskRoles: roles });
      svc.changed();
      return null;
    }
    default: throw new IdeError('bad_request', `Unknown request ${String(p.type)}`);
  }
}
