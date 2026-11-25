// apps/daemon/src/ide/extras-contract.ts
//
// Phase 5's half of the IDE WS contract (dispatched from ws-contract.ts, answered by `ide_result`): the history
// browser, plans, usage, installed items and marketplaces.
//
// UI → daemon:
//   ide_history_list {projectId, query?} → IdeHistoryEntry[] · ide_history_resume {projectId, adapterId, resumeId, view?, title?} → IdeSession
//   ide_history_trash_target {projectId, resumeId} → path (main moves it to the Trash)
//   ide_plans_list → IdePlanEntry[] · ide_plans_read {name} → markdown · ide_usage → {claude, opencode}
//   ide_ext_list {projectId?, agent: 'claude'|'opencode', section} → {global, project, groups?}
//   ide_ext_plugin {action: enable|disable|uninstall|update, ref} · ide_ext_mcp_remove {name, scope: global|project, projectId?}
//   ide_ext_trash_target {projectId?, sourcePath} → {path} (user skills / agents only; main moves it to the Trash)
//   ide_market_list · ide_market_add {source, scope} · ide_market_remove {name} · ide_market_update {name?}
//   ide_market_install {ref, scope} · ide_market_updates → {ref, latestVersion, updateAvailable}[]
//   Every CLI action returns {ok} | {ok:false, error} as DATA (the claude CLI's own message).

import { claudeTrashTarget, listClaudeItems, listMarketplaces, marketplaceAction, pluginAction, pluginUpdates, removeMcpServer } from './extensions/claude';
import { listOpencodeItems } from './extensions/opencode';
import { listPlans, readPlan } from './plans';
import { IdeError, type IdeService } from './service';

export const EXTRAS_TYPES: ReadonlySet<string> = new Set([
  'ide_history_list', 'ide_history_resume', 'ide_history_trash_target', 'ide_plans_list', 'ide_plans_read', 'ide_usage',
  'ide_ext_list', 'ide_ext_plugin', 'ide_ext_mcp_remove', 'ide_ext_trash_target',
  'ide_market_list', 'ide_market_add', 'ide_market_remove', 'ide_market_update', 'ide_market_install', 'ide_market_updates',
]);

const str = (v: unknown): string => (typeof v === 'string' ? v : '');
const projectPath = (svc: IdeService, id: unknown): string | null => (typeof id === 'string' && id ? svc.state().projects.find((x) => x.id === id)?.path ?? null : null);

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
    case 'ide_ext_list': {
      const root = projectPath(svc, p.projectId);
      if (p.agent === 'opencode') {
        if (p.section !== 'agents' && p.section !== 'commands' && p.section !== 'mcp') throw new IdeError('bad_request', 'Unknown section');
        return listOpencodeItems(p.section, root);
      }
      if (p.section !== 'skills' && p.section !== 'plugins' && p.section !== 'mcp' && p.section !== 'agents') throw new IdeError('bad_request', 'Unknown section');
      return listClaudeItems(p.section, root);
    }
    case 'ide_ext_plugin': {
      if (!['enable', 'disable', 'uninstall', 'update'].includes(p.action)) throw new IdeError('bad_request', 'Unknown action');
      return pluginAction(p.action, str(p.ref));
    }
    case 'ide_ext_mcp_remove': return removeMcpServer(str(p.name), p.scope === 'project' ? 'project' : 'global', projectPath(svc, p.projectId));
    case 'ide_ext_trash_target': {
      const t = claudeTrashTarget(str(p.sourcePath), projectPath(svc, p.projectId));
      if (!t) throw new IdeError('bad_request', 'Only your own skills and agents can be deleted here; a plugin brings its own.');
      return { path: t };
    }
    case 'ide_market_list': return listMarketplaces();
    case 'ide_market_add': return marketplaceAction({ action: 'add', source: str(p.source), scope: str(p.scope) || 'user' });
    case 'ide_market_remove': return marketplaceAction({ action: 'remove', name: str(p.name) });
    case 'ide_market_update': return marketplaceAction({ action: 'update', ...(str(p.name) ? { name: str(p.name) } : {}) });
    case 'ide_market_install': return marketplaceAction({ action: 'install', ref: str(p.ref), scope: str(p.scope) || 'user' });
    case 'ide_market_updates': return pluginUpdates();
    default: throw new IdeError('bad_request', `Unknown request ${String(p.type)}`);
  }
}
