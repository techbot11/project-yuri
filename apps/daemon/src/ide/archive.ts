// apps/daemon/src/ide/archive.ts
//
// Auto-archive: a session nobody has used for 5 days leaves the sidebar (it stays in History and can be resumed).
// Never a pinned session, one still running, or one working for a task that has not ended. Sessions an agent
// started under it go with it.

import type { IdeState } from '@yuri/shared-types';

export const AUTO_ARCHIVE_AFTER_MS = 5 * 24 * 60 * 60_000;
const ENDED = new Set(['done', 'failed', 'cancelled']);

export function idleSessionsToArchive(state: IdeState, live: ReadonlySet<string>, now: number): string[] {
  const onLiveTask = new Set(state.taskMembers
    .filter((m) => { const t = state.tasks.find((x) => x.id === m.taskId); return !!t && !ENDED.has(t.status); })
    .map((m) => m.sessionId));
  const keep = (s: IdeState['sessions'][number]) => !!s.archivedAt || s.pinned || live.has(s.id) || onLiveTask.has(s.id);
  const cutoff = now - AUTO_ARCHIVE_AFTER_MS;
  const out = new Set(state.sessions.filter((s) => !keep(s) && (s.lastActiveAt ?? s.createdAt) < cutoff).map((s) => s.id));
  // A sub-session follows its archived parent, unless it is itself pinned, running or on a live task.
  for (let grew = true; grew;) {
    grew = false;
    for (const s of state.sessions) if (!out.has(s.id) && s.parentSessionId && out.has(s.parentSessionId) && !keep(s)) { out.add(s.id); grew = true; }
  }
  return [...out];
}
