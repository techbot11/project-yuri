import type { IdeApprovalRequest } from '@yuri/shared-types';
import { describe, expect, it, vi } from 'vitest';
import { IdeApprovals, isIdeId } from './approvals';

const req = (over: Partial<IdeApprovalRequest> = {}): IdeApprovalRequest => ({
  id: 'ide-abc123abc123', sessionId: 'S1', kind: 'tool', title: 'Bash: ls', detail: 'ls', canAlways: true, createdAt: 5, ...over,
});

function setup() {
  const sent: any[] = [];
  const d = {
    broadcast: (m: object) => sent.push(m),
    answerHost: vi.fn(async () => true),
    answerOpencode: vi.fn(async () => true),
    answerOpencodeForm: vi.fn(async () => true),
    sessionName: () => 'fix auth',
    sessionDir: () => '/code/yuri',
  };
  return { a: new IdeApprovals(d), d, sent };
}

describe('IdeApprovals', () => {
  it('a tool approval is broadcast as permission_request with who = session name and sessionId', () => {
    const { a, sent } = setup();
    a.raise(req(), { kind: 'host' });
    const card = sent.find((m) => m.type === 'permission_request');
    expect(card.request).toMatchObject({ id: 'ide-abc123abc123', sessionId: 'S1', who: 'fix auth', directory: '/code/yuri', always: ['ls'] });
    expect(isIdeId(card.request.id)).toBe(true);
  });

  it('a question is sent as ide_approval only, not on the permission channel', () => {
    const { a, sent } = setup();
    a.raise(req({ kind: 'question' }), { kind: 'host' });
    expect(sent.map((m) => m.type)).toEqual(['ide_approval']);
  });

  it('second reply for the same id is ignored and both surfaces get permission_resolved once', async () => {
    const { a, d, sent } = setup();
    a.raise(req(), { kind: 'host' });
    await a.reply('ide-abc123abc123', 'once');
    await a.reply('ide-abc123abc123', 'reject');
    expect(d.answerHost).toHaveBeenCalledTimes(1);
    expect(sent.filter((m) => m.type === 'permission_resolved')).toEqual([{ type: 'permission_resolved', id: 'ide-abc123abc123', reply: 'once' }]);
    expect(sent.filter((m) => m.type === 'ide_approval_resolved')).toHaveLength(1);
  });

  it('reply always on a host approval sends behavior allow with always true', async () => {
    const { a, d } = setup();
    a.raise(req(), { kind: 'host' });
    await a.reply('ide-abc123abc123', 'always');
    expect(d.answerHost).toHaveBeenCalledWith('ide-abc123abc123', { behavior: 'allow', always: true });
  });

  it('opencode-origin approval answers through answerOpencode with the native id', async () => {
    const { a, d } = setup();
    a.raise(req(), { kind: 'opencode', nativeId: 'per_9' });
    await a.reply('ide-abc123abc123', 'reject');
    expect(d.answerOpencode).toHaveBeenCalledWith('per_9', 'reject');
  });

  it('resolved from elsewhere clears it once; dropSession expires a session\'s requests', () => {
    const { a, sent } = setup();
    a.raise(req(), { kind: 'host' });
    a.raise(req({ id: 'ide-000000000002', sessionId: 'S2' }), { kind: 'host' });
    a.resolved('ide-abc123abc123', 'once');
    a.resolved('ide-abc123abc123', 'once');
    a.dropSession('S2');
    expect(sent.filter((m) => m.type === 'permission_resolved').map((m) => m.reply)).toEqual(['once', 'expired']);
    expect(a.pending_()).toEqual([]);
  });
});
