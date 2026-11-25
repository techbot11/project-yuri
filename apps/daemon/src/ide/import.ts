// apps/daemon/src/ide/import.ts
//
// One-time import from the reference app's state file (spec §5.10), which the USER picked in the native
// file dialog — this code never names or guesses that path. Read only; never writes the source.
// Imported: projects (not "home"), groups, sessions incl. archived ones; skipped: terminals, tasks.

import type { IdeAdapterId, IdeView } from '@yuri/shared-types';
import type { IdeStore } from '@yuri/memory-engine';

export interface ImportSummary {
  projects: number; groups: number; sessions: number; unavailable: number;
  skipped: { path: string; reason: 'missing' | 'duplicate' }[];
}

const isObj = (v: unknown): v is Record<string, any> => !!v && typeof v === 'object' && !Array.isArray(v);
const str = (v: unknown): string | null => (typeof v === 'string' && v.trim() ? v : null);
const PM = new Set(['npm', 'pnpm', 'yarn', 'bun']);

export function importReferenceState(raw: unknown, store: IdeStore, exists: (p: string) => boolean): ImportSummary {
  if (!isObj(raw) || !Array.isArray(raw.projects) || !Array.isArray(raw.sessions)) throw new Error('not_a_state_file');
  const summary: ImportSummary = { projects: 0, groups: 0, sessions: 0, unavailable: 0, skipped: [] };
  const known = new Set(store.state().projects.map((p) => p.path));

  const groupId = new Map<string, string>();
  for (const g of Array.isArray(raw.groups) ? raw.groups : []) {
    if (!isObj(g) || !str(g.id) || !str(g.name)) continue;
    groupId.set(g.id, store.addGroup({ name: g.name, gradient: str(g.gradient) ?? 'ember' }).id);
    summary.groups++;
  }

  const projectId = new Map<string, string>();
  const projects = raw.projects.filter(isObj);
  // Parents first, so a worktree row can point at its parent's new id.
  for (const p of [...projects].sort((a, b) => Number(!!a.parentProjectId) - Number(!!b.parentProjectId))) {
    const path = str(p.path);
    if (!str(p.id) || !path || p.isHome) continue;
    if (known.has(path)) { summary.skipped.push({ path, reason: 'duplicate' }); continue; }
    if (!exists(path)) { summary.skipped.push({ path, reason: 'missing' }); continue; }
    const added = store.addProject({
      name: str(p.name) ?? path.split('/').pop()!, path, color: str(p.color) ?? '#dd8a6a',
      groupId: (str(p.groupId) && groupId.get(p.groupId)) || null, badge: str(p.badge),
      parentProjectId: (str(p.parentProjectId) && projectId.get(p.parentProjectId)) || null,
      worktreeBranch: str(p.worktreeBranch), packageManager: PM.has(p.packageManagerOverride) ? p.packageManagerOverride : null,
      worktreeSetup: str(p.worktreeSetup), worktreeCleanup: str(p.worktreeCleanup),
    });
    known.add(path);
    projectId.set(p.id, added.id);
    summary.projects++;
  }

  const sessions = [...raw.sessions, ...(Array.isArray(raw.archivedSessions) ? raw.archivedSessions : [])].filter(isObj);
  for (const s of sessions) {
    const pid = str(s.projectId) && projectId.get(s.projectId);
    if (!pid) continue;
    const adapter = str(s.adapterId) ?? (s.kind === 'claude' ? 'claude' : null);
    if (!adapter) continue;
    const available = adapter === 'claude' || adapter === 'opencode' || adapter === 'plain';
    const view: IdeView = s.view === 'chat' ? 'chat' : 'terminal';
    const added = store.addSession({
      projectId: pid, name: str(s.name) ?? 'Session', cwd: str(s.cwd) ?? '', adapterId: (available ? adapter : 'plain') as IdeAdapterId,
      view, resumeId: available ? str(s.resumeId) : null, extraArgs: str(s.extraArgs),
    });
    store.updateSession(added.id, {
      pinned: !!s.pinned, nameSetByUser: !!s.nameSetByUser,
      ...(typeof s.lastActiveAt === 'number' ? { lastActiveAt: s.lastActiveAt } : {}),
      // A session on an agent Yuri can't run yet (Codex) is kept, archived, so nothing is lost.
      ...(typeof s.archivedAt === 'number' ? { archivedAt: s.archivedAt } : available ? {} : { archivedAt: Date.now() }),
    });
    if (!available) summary.unavailable++;
    summary.sessions++;
  }
  return summary;
}
