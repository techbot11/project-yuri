// apps/daemon/src/ide/extras-contract.ts
//
// Phase 5's half of the IDE WS contract (dispatched from ws-contract.ts, answered by `ide_result`): the history
// browser, plans, usage, installed items and marketplaces.
//
// UI → daemon:
//   ide_history_list {projectId, query?} → IdeHistoryEntry[] · ide_history_resume {projectId, adapterId, resumeId, view?, title?} → IdeSession
//   ide_history_trash_target {projectId, resumeId} → path (main moves it to the Trash)
//   ide_plans_list → IdePlanEntry[] · ide_plans_read {name} → markdown · ide_usage → {claude, opencode}

import { listPlans, readPlan } from './plans';
import { IdeError, type IdeService } from './service';

export const EXTRAS_TYPES: ReadonlySet<string> = new Set([
  'ide_history_list', 'ide_history_resume', 'ide_history_trash_target', 'ide_plans_list', 'ide_plans_read', 'ide_usage',
]);

const str = (v: unknown): string => (typeof v === 'string' ? v : '');

export async function extrasRequest(svc: IdeService, p: any): Promise<unknown> {
  switch (p.type as string) {
    case 'ide_history_list': return svc.history(str(p.projectId), str(p.query).slice(0, 200) || undefined);
    case 'ide_history_resume': {
      if (p.adapterId !== 'claude' && p.adapterId !== 'opencode') throw new IdeError('bad_request', 'adapterId must be claude or opencode');
      return svc.resumeFromHistory({
        projectId: str(p.projectId), adapterId: p.adapterId, resumeId: str(p.resumeId),
        ...(p.view === 'chat' || p.view === 'terminal' ? { view: p.view } : {}), ...(str(p.title) ? { title: str(p.title) } : {}),
      });
    }
    case 'ide_history_trash_target': return { path: svc.historyTrashTarget(str(p.projectId), str(p.resumeId)) };
    case 'ide_plans_list': return listPlans();
    case 'ide_plans_read': return readPlan(str(p.name)).catch(() => { throw new IdeError('not_found', 'That plan is gone'); });
    case 'ide_usage': return svc.usage();
    default: throw new IdeError('bad_request', `Unknown request ${String(p.type)}`);
  }
}
