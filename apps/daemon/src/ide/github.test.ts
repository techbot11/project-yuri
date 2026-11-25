import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { claudeProjectSlug } from '@yuri/agent-watch/node';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  commentOnPullRequest, commentOnPullRequestLine, excerptLog, getPullRequestCheckLogs, getPullRequestDetail, lookupPullRequest,
  mergeBlockReason, mergePullRequest, replyToThread, reviewPullRequest, sessionPullRequestUrls, setThreadResolved, writeAgentBrief, type GhRun,
} from './github';

// Synthetic, shaped like `gh pr view --json …` / `gh api graphql` output.
const SUMMARY = {
  number: 12, title: 'Add the git panel', url: 'https://github.com/acme/app/pull/12', state: 'OPEN', isDraft: false,
  headRefName: 'feat/git', baseRefName: 'main',
  statusCheckRollup: [
    { __typename: 'CheckRun', name: 'test', status: 'COMPLETED', conclusion: 'SUCCESS', detailsUrl: 'https://github.com/acme/app/actions/runs/1/job/11' },
    { __typename: 'CheckRun', name: 'lint', status: 'COMPLETED', conclusion: 'FAILURE', detailsUrl: 'https://github.com/acme/app/actions/runs/1/job/22' },
    { __typename: 'StatusContext', context: 'ci/legacy', state: 'PENDING', targetUrl: null },
  ],
};
const DETAIL = {
  ...SUMMARY, body: 'Body', author: { login: 'ankur' }, createdAt: '2026-11-20T00:00:00Z', updatedAt: '2026-11-21T00:00:00Z',
  additions: 10, deletions: 2, baseRefOid: 'a'.repeat(40), headRefOid: 'b'.repeat(40), mergeable: 'MERGEABLE', mergeStateStatus: 'CLEAN',
  reviewDecision: 'APPROVED', labels: [{ name: 'ide' }], reviewRequests: [{ login: 'sam' }], files: [{ path: 'a.ts', additions: 10, deletions: 2 }],
  comments: [{ id: 'c1', author: { login: 'sam' }, body: 'LGTM', createdAt: '2026-11-21T00:00:00Z', url: 'u' }],
  reviews: [{ id: 'r1', author: { login: 'sam' }, state: 'APPROVED', body: '', submittedAt: 'x' }, { id: 'r2', author: null, state: 'COMMENTED', body: '  ', submittedAt: 'y' }],
};
const EXTRAS = { data: { repository: {
  viewerPermission: 'WRITE', mergeCommitAllowed: true, squashMergeAllowed: true, rebaseMergeAllowed: false,
  pullRequest: { viewerDidAuthor: true, reviewThreads: { nodes: [{
    id: 'T_1', isResolved: false, isOutdated: false, path: 'a.ts', line: null, originalLine: 4, diffSide: 'RIGHT',
    viewerCanResolve: true, viewerCanUnresolve: false, viewerCanReply: true,
    comments: { nodes: [{ id: 'k1', body: 'rename this', createdAt: 'z', url: null, diffHunk: '@@ -1 +1 @@', author: { login: 'sam' } }] },
  }] } },
} } };

type Call = { cwd: string; args: string[] };
function fakeGh(answer: (args: string[]) => { stdout?: string; stderr?: string; code?: number }): { gh: GhRun; calls: Call[] } {
  const calls: Call[] = [];
  return { calls, gh: async (cwd, args) => { calls.push({ cwd, args }); const a = answer(args); return { stdout: a.stdout ?? '', stderr: a.stderr ?? '', code: a.code ?? 0 }; } };
}

let root: string;
beforeEach(() => { root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'yide-gh-'))); });
afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

describe('github via gh', { timeout: 30_000 }, () => {
  it('lookup maps state, draft and checks rollup', async () => {
    const { gh, calls } = fakeGh(() => ({ stdout: JSON.stringify({ ...SUMMARY, isDraft: true }) }));
    expect(await lookupPullRequest(root, gh)).toEqual({ available: true, pr: {
      number: 12, title: 'Add the git panel', url: SUMMARY.url, state: 'draft', checks: 'failing', headRefName: 'feat/git', baseRefName: 'main',
    } });
    expect(calls[0]!.args).toEqual(['pr', 'view', '--json', 'number,title,url,state,isDraft,headRefName,baseRefName,statusCheckRollup']);
  });

  it('no PR → available, null; gh missing → unavailable', async () => {
    expect(await lookupPullRequest(root, fakeGh(() => ({ code: 1, stderr: 'no pull requests found for branch "x"' })).gh)).toEqual({ available: true, pr: null });
    expect(await lookupPullRequest(root, fakeGh(() => ({ code: 1, stderr: 'spawn gh ENOENT' })).gh)).toEqual({ available: false, pr: null });
  });

  it('detail joins review threads, reviews and merge methods', async () => {
    const { gh } = fakeGh((a) => ({ stdout: JSON.stringify(a[0] === 'api' ? EXTRAS : DETAIL) }));
    const r = await getPullRequestDetail(root, 12, gh);
    if (!r.ok) throw new Error(r.error);
    expect(r.pr).toMatchObject({
      number: 12, state: 'open', author: 'ankur', reviewDecision: 'approved', reviewers: ['sam'], labels: ['ide'],
      mergeMethods: ['squash', 'merge'], mergeBlockReason: null, viewerIsAuthor: true, diff: null,
      reviews: [{ id: 'r1', author: 'sam', state: 'approved', body: '', submittedAt: 'x' }],
    });
    expect(r.pr.threads).toEqual([{ id: 'T_1', path: 'a.ts', line: 4, side: 'right', resolved: false, outdated: false, canResolve: true, canReply: true,
      diffHunk: '@@ -1 +1 @@', comments: [{ id: 'k1', author: 'sam', body: 'rename this', createdAt: 'z', url: null }] }]);
    expect(r.pr.checkList.map((c) => c.status)).toEqual(['passing', 'failing', 'pending']);
  });

  it('merge refuses a draft / conflicting / no-permission PR with the reason', async () => {
    expect(mergeBlockReason({ state: 'OPEN', isDraft: true })).toBe('Draft pull requests can’t be merged — mark it ready for review first.');
    expect(mergeBlockReason({ state: 'OPEN', mergeable: 'CONFLICTING' })).toBe('This branch has conflicts with the base branch.');
    expect(mergeBlockReason({ state: 'OPEN', mergeStateStatus: 'BLOCKED', reviewDecision: 'REVIEW_REQUIRED' })).toBe('A required approving review is missing.');
    const blocked = fakeGh(() => ({ stdout: JSON.stringify({ state: 'MERGED' }) }));
    expect(await mergePullRequest(root, 12, 'squash', blocked.gh)).toEqual({ ok: false, error: 'This pull request is already merged.' });
    expect(blocked.calls).toHaveLength(1);
    const ok = fakeGh((a) => ({ stdout: a[1] === 'view' ? JSON.stringify({ state: 'OPEN', mergeStateStatus: 'CLEAN', headRefOid: 'c'.repeat(40) }) : '' }));
    expect(await mergePullRequest(root, 12, 'rebase', ok.gh)).toEqual({ ok: true });
    expect(ok.calls[1]!.args).toEqual(['pr', 'merge', '12', '--rebase', '--match-head-commit', 'c'.repeat(40)]);
    const noHead = fakeGh(() => ({ stdout: JSON.stringify({ state: 'OPEN', mergeStateStatus: 'CLEAN' }) }));
    expect(await mergePullRequest(root, 12, 'merge', noHead.gh)).toMatchObject({ ok: false });
    expect(noHead.calls).toHaveLength(1);
    const det = fakeGh((a) => ({ stdout: JSON.stringify(a[0] === 'api' ? { data: { repository: { ...EXTRAS.data.repository, viewerPermission: 'READ' } } } : DETAIL) }));
    const r = await getPullRequestDetail(root, 12, det.gh);
    expect(r.ok && r.pr.mergeBlockReason).toBe('You don’t have permission to merge in this repository.');
  });

  it('comment passes the body as one --body= arg; review too', async () => {
    const { gh, calls } = fakeGh(() => ({}));
    expect(await commentOnPullRequest(root, 12, '--repo evil/x', gh)).toEqual({ ok: true });
    expect(calls[0]!.args).toEqual(['pr', 'comment', '12', '--body=--repo evil/x']);
    await reviewPullRequest(root, 12, 'request-changes', '-x', gh);
    expect(calls[1]!.args).toEqual(['pr', 'review', '12', '--request-changes', '--body=-x']);
    await reviewPullRequest(root, 12, 'approve', '  ', gh);
    expect(calls[2]!.args).toEqual(['pr', 'review', '12', '--approve']);
  });

  it('refuses a non-integer PR number', async () => {
    const { gh, calls } = fakeGh(() => ({}));
    expect(await commentOnPullRequest(root, 1.5, 'x', gh)).toEqual({ ok: false, error: 'Not a pull request number' });
    expect(await mergePullRequest(root, -2, 'merge', gh)).toEqual({ ok: false, error: 'Not a pull request number' });
    expect(calls).toHaveLength(0);
  });

  it('line comment uses -f/-F fields and the remembered host', async () => {
    const view = fakeGh(() => ({ stdout: JSON.stringify({ ...SUMMARY, url: 'https://ghe.acme.io/acme/app/pull/12' }) }));
    await lookupPullRequest(root, view.gh);
    const { gh, calls } = fakeGh(() => ({}));
    expect(await commentOnPullRequestLine(root, 12, { commitId: 'b'.repeat(40), path: 'a.ts', line: 4, side: 'left', body: 'why?' }, gh)).toEqual({ ok: true });
    expect(calls[0]!.args).toEqual(['api', '--hostname', 'ghe.acme.io', 'repos/acme/app/pulls/12/comments',
      '-f', 'body=why?', '-f', `commit_id=${'b'.repeat(40)}`, '-f', 'path=a.ts', '-F', 'line=4', '-f', 'side=LEFT']);
    expect(await commentOnPullRequestLine(root, 12, { commitId: 'nope', path: 'a.ts', line: 4, side: 'left', body: 'x' }, gh)).toMatchObject({ ok: false });
  });

  it('reply/resolve run graphql mutations and surface errors', async () => {
    const ok = fakeGh(() => ({ stdout: '{"data":{}}' }));
    expect(await replyToThread(root, 'T_1', 'done', ok.gh)).toEqual({ ok: true });
    expect(ok.calls[0]!.args).toEqual(expect.arrayContaining(['api', 'graphql', '-f', 'threadId=T_1', '-f', 'body=done']));
    expect(await setThreadResolved(root, 'T_1', true, ok.gh)).toEqual({ ok: true });
    expect(ok.calls[1]!.args.join(' ')).toContain('resolveReviewThread');
    const bad = fakeGh(() => ({ stdout: '{"errors":[{"message":"nope"}]}' }));
    expect(await setThreadResolved(root, 'T_1', false, bad.gh)).toEqual({ ok: false, error: 'nope' });
    expect(await replyToThread(root, 'T 1; x', 'y', ok.gh)).toMatchObject({ ok: false });
  });

  it('check logs keep error lines and the tail', async () => {
    const lines = Array.from({ length: 400 }, (_, i) => (i === 10 ? '##[error] boom early' : `line ${i}`));
    const text = excerptLog(lines.join('\n'));
    expect(text.split('\n')[0]).toBe('##[error] boom early');
    expect(text).toContain('line 399');
    expect(text).not.toContain('line 100\n');
    const { gh, calls } = fakeGh(() => ({ stdout: 'error: failed\nok' }));
    const logs = await getPullRequestCheckLogs(root, [{ name: 'lint', url: 'https://github.com/acme/app/actions/runs/1/job/22' }, { name: 'ext', url: 'https://ci.example.com/x' }], gh);
    expect(logs).toEqual([{ name: 'lint', url: 'https://github.com/acme/app/actions/runs/1/job/22', log: 'error: failed\nok' }, { name: 'ext', url: 'https://ci.example.com/x', log: null }]);
    expect(calls[0]!.args).toEqual(['api', 'repos/acme/app/actions/jobs/22/logs']);
    // A check URL on another host, or with dot segments, is never fetched with the user's gh token.
    const other = fakeGh(() => ({ stdout: 'x' }));
    const odd = await getPullRequestCheckLogs(root, [
      { name: 'a', url: 'https://evil.example/acme/app/actions/runs/1/job/2' },
      { name: 'b', url: 'https://github.com/../../actions/runs/1/job/2' },
      { name: 'c', url: 'http://github.com/acme/app/actions/runs/1/job/2' },
    ], other.gh);
    expect(odd.map((x) => x.log)).toEqual([null, null, null]);
    expect(other.calls).toHaveLength(0);
  });

  it('writeAgentBrief sanitises the slug and writes under the git dir', async () => {
    execFileSync('git', ['init', '-q'], { cwd: root });
    const r = await writeAgentBrief(root, '../pr 12/review', '# Brief');
    expect(r).toEqual({ ok: true, path: path.join(root, '.git', 'yuri-ide', 'briefs', '..-pr-12-review.md') });
    expect(fs.readFileSync(path.join(root, '.git', 'yuri-ide', 'briefs', '..-pr-12-review.md'), 'utf8')).toBe('# Brief');
  });

  it('sessionPullRequestUrls reads pr-link lines', async () => {
    const dir = path.join(root, '.claude', 'projects', claudeProjectSlug('/code/app'));
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'abc-123.jsonl'), `{"type":"user"}\n{"type":"pr-link","prUrl":"https://github.com/acme/app/pull/12"}\nnot json "pr-link"\n`);
    expect(await sessionPullRequestUrls('/code/app', 'abc-123', root)).toEqual(['https://github.com/acme/app/pull/12']);
    expect(await sessionPullRequestUrls('/code/app', '../etc', root)).toEqual([]);
  });
});
