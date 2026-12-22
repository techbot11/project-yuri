import { describe, expect, it } from 'vitest';
import { normalizeRequest } from './hard-lines';
import { grantFor, hasGrant, OpencodeCardGrants, rememberGrant } from './card-grants';

const H = '/home/u';
const req = (tool: string, input: unknown) => normalizeRequest(tool, input, '/repo', H);
function fakeStore(initial: any[] = []) {
  const rows: any[] = [...initial];
  return { rows, rules: () => rows, addRule: (r: any) => { const row = { ...r, id: `spr_${rows.length}`, createdAt: 1, specialistId: r.specialistId ?? null }; rows.push(row); return row; } };
}
const card = (over: Record<string, unknown> = {}) => ({
  id: 'per_1', sessionId: 'ses_1', directory: '/repo', kind: 'bash', patterns: ['git push origin main'], always: ['git push *'],
  target: 'git push origin main', action: 'wants to run a command', askedAt: 1, ...over,
});

describe('what Always on a card would allow', () => {
  it('is the exact command, file or tool that was asked', () => {
    expect(grantFor(req('Bash', { command: '  git push origin main ' }))).toEqual({ kind: 'shell', pattern: 'git push origin main' });
    expect(grantFor(req('Edit', { file_path: '/etc/hosts' }))).toEqual({ kind: 'edit', pattern: '/etc/hosts' });
    expect(grantFor(req('WebFetch', { url: 'https://x.test' }))).toEqual({ kind: 'other', pattern: 'WebFetch' });
  });
  it('is nothing for a sub-agent or a command too long to show', () => {
    expect(grantFor(req('Agent', { prompt: 'x' }))).toBeNull();
    expect(grantFor(req('Bash', { command: `echo ${'a'.repeat(1001)}` }))).toBeNull();
  });
});

describe('remembering a grant', () => {
  const grant = { kind: 'shell' as const, pattern: 'git push origin main' };
  it('saves it for that specialist only, once', () => {
    const store = fakeStore();
    expect(rememberGrant(store as any, 'sp1', grant)).toMatchObject({ kind: 'shell', pattern: 'git push origin main', decision: 'allow', source: 'card_always', specialistId: 'sp1' });
    expect(rememberGrant(store as any, 'sp1', grant)).toBeNull();
    expect(store.rows).toHaveLength(1);
    expect(hasGrant(store.rules(), 'sp1', grant)).toBe(true);
    expect(hasGrant(store.rules(), 'sp2', grant)).toBe(false);
    expect(hasGrant(store.rules(), 'sp1', { kind: 'shell', pattern: 'git push origin main --force' })).toBe(false);
  });
  it('is not matched by an ordinary rule with the same text', () => {
    const rules = [{ id: 'r', kind: 'shell', pattern: 'git push origin main', decision: 'allow', source: 'user_verdict', createdAt: 1, specialistId: 'sp1' }];
    expect(hasGrant(rules as any, 'sp1', grant)).toBe(false);
  });
});

describe('an opencode specialist\'s card', () => {
  const grant = { kind: 'shell' as const, pattern: 'git push origin main' };
  it('offers Yuri\'s exact grant instead of opencode\'s project-wide pattern, and never sends "always" to opencode', () => {
    const g = new OpencodeCardGrants();
    g.noteAsk('ses_1', ['git push origin main'], 'sp1', grant);
    expect(g.card(card() as any)).toMatchObject({ always: ['git push origin main'], canAlways: true });
    // A window that joins later is shown the same card, not opencode's own.
    expect(g.view(card() as any)).toMatchObject({ always: ['git push origin main'], canAlways: true });
    expect(g.reply('per_1', 'always')).toEqual({ reply: 'once', remember: { specialistId: 'sp1', grant } });
    // Answered: nothing left to remember for that card.
    expect(g.reply('per_1', 'always')).toEqual({ reply: 'always' });
  });
  it('passes once and reject through, remembering nothing', () => {
    const g = new OpencodeCardGrants();
    g.noteAsk('ses_1', ['git push origin main'], 'sp1', grant);
    g.card(card() as any);
    expect(g.reply('per_1', 'reject')).toEqual({ reply: 'reject' });
    g.noteAsk('ses_1', ['git push origin main'], 'sp1', grant);
    g.card(card({ id: 'per_2' }) as any);
    expect(g.reply('per_2', 'once')).toEqual({ reply: 'once' });
  });
  it('shows no Always when the ask cannot be remembered (a sub-agent, or more than one candidate command)', () => {
    const g = new OpencodeCardGrants();
    g.noteAsk('ses_1', ['*'], 'sp1', null);
    expect(g.card(card({ patterns: ['*'] }) as any)).toMatchObject({ always: [], canAlways: false });
    expect(g.reply('per_1', 'always')).toEqual({ reply: 'once' });
    g.noteAsk('ses_2', ['cat a'], 'sp1', { kind: 'shell', pattern: 'cat a' });
    g.noteAsk('ses_2', ['cat a'], 'sp1', { kind: 'shell', pattern: 'echo "cat a"' });
    expect(g.card(card({ id: 'per_3', sessionId: 'ses_2', patterns: ['cat a'] }) as any)).toMatchObject({ always: [], canAlways: false });
  });
  it('leaves a card it knows nothing about as it is (her own thinking, a job)', () => {
    const g = new OpencodeCardGrants();
    const c = card();
    expect(g.card(c as any)).toBe(c);
    expect(g.reply('per_1', 'always')).toEqual({ reply: 'always' });
  });
  it('forgets an ask that no card followed', () => {
    let now = 0;
    const g = new OpencodeCardGrants(() => now);
    g.noteAsk('ses_1', ['git push origin main'], 'sp1', grant);
    now = 5 * 60_000 + 1;
    const c = card();
    expect(g.card(c as any)).toBe(c);
  });
});
