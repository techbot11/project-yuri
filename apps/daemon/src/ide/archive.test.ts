import type { IdeSession, IdeState } from '@yuri/shared-types';
import { describe, expect, it } from 'vitest';
import { AUTO_ARCHIVE_AFTER_MS, idleSessionsToArchive } from './archive';

const now = 10 * AUTO_ARCHIVE_AFTER_MS;
const old = now - AUTO_ARCHIVE_AFTER_MS - 1;
const s = (id: string, extra: Partial<IdeSession> = {}): IdeSession => ({
  id, projectId: 'p', name: id, cwd: '/p', adapterId: 'claude', view: 'chat', resumeId: null, extraArgs: null, pinned: false, nameSetByUser: false,
  order: 0, createdAt: old, lastActiveAt: null, archivedAt: null, parentSessionId: null, createdBy: 'user', ...extra,
});

describe('auto-archive', () => {
  it('archives only idle, unpinned, stopped sessions not on a live task', () => {
    const state = {
      sessions: [s('idle'), s('recent', { lastActiveAt: now - 1000 }), s('pinned', { pinned: true }), s('live'), s('member'), s('done-member'), s('gone', { archivedAt: 1 })],
      tasks: [{ id: 'k1', status: 'running' }, { id: 'k2', status: 'done' }],
      taskMembers: [{ taskId: 'k1', sessionId: 'member' }, { taskId: 'k2', sessionId: 'done-member' }],
    } as unknown as IdeState;
    expect(idleSessionsToArchive(state, new Set(['live']), now)).toEqual(['idle', 'done-member']);
  });

  it('a sub-session follows its parent unless it is pinned, running or on a live task', () => {
    const state = {
      sessions: [s('parent'), s('kid', { parentSessionId: 'parent', lastActiveAt: now }), s('pinnedKid', { parentSessionId: 'parent', pinned: true }),
        s('liveKid', { parentSessionId: 'parent', lastActiveAt: now }), s('grandkid', { parentSessionId: 'kid', lastActiveAt: now })],
      tasks: [], taskMembers: [],
    } as unknown as IdeState;
    expect(idleSessionsToArchive(state, new Set(['liveKid']), now).sort()).toEqual(['grandkid', 'kid', 'parent']);
  });
});
