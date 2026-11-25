// apps/daemon/src/ide/github.ts
//
// Pull requests through the user's own GitHub CLI (`gh`, their auth, their hosts): the PR for the current
// branch, its details with review threads and merge rules, the diff, failing checks' logs, comments, line
// comments, thread replies / resolution, reviews, merge, and the briefs Yuri IDE hands to an agent. gh runs
// through execFile with argv; user text rides as ONE argv element (`--body=<text>`, `-f key=<text>`) so it is
// never read as a flag. Nothing here runs unless the user clicked it.

import { execFile } from 'node:child_process';
import { createReadStream, promises as fsp, statSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { promisify } from 'node:util';
import { claudeProjectSlug } from '@yuri/agent-watch/node';
import type { IdeActionResult, IdePrCheck, IdePrChecks, IdePrDetail, IdePrMergeMethod, IdePrState, IdePrSummary, IdePrThread } from '@yuri/shared-types';
import { ideChildEnv } from './env';
import { isCommitHash, runGit } from './git/git';

const execFileAsync = promisify(execFile);
const MAX_BUFFER = 16 * 1024 * 1024;
const GH_TIMEOUT_MS = 30_000;

export type GhRun = (cwd: string, args: string[]) => Promise<{ stdout: string; stderr: string; code: number }>;

export const runGh: GhRun = async (cwd, args) => {
  try {
    const { stdout, stderr } = await execFileAsync('gh', args, {
      cwd, maxBuffer: MAX_BUFFER, timeout: GH_TIMEOUT_MS,
      env: ideChildEnv(process.env, { GH_PROMPT_DISABLED: '1', GH_NO_UPDATE_NOTIFIER: '1', NO_COLOR: '1' }),
    });
    return { stdout, stderr, code: 0 };
  } catch (err) {
    const e = err as { stdout?: string; stderr?: string; message?: string; code?: unknown };
    return { stdout: e.stdout ?? '', stderr: e.stderr ?? e.message ?? '', code: typeof e.code === 'number' ? e.code : 1 };
  }
};

const errorText = (r: { stdout: string; stderr: string }): string => (r.stderr || r.stdout).trim() || 'GitHub CLI command failed';
const toAction = (r: { stdout: string; stderr: string; code: number }): IdeActionResult => (r.code === 0 ? { ok: true } : { ok: false, error: errorText(r) });
const parseJson = (raw: string): any => { try { return JSON.parse(raw); } catch { return null; } };
const validNumber = (n: unknown): n is number => typeof n === 'number' && Number.isInteger(n) && n > 0 && n < 1e9;
const NOT_A_NUMBER: IdeActionResult = { ok: false, error: 'Not a pull request number' };
const THREAD_ID = /^[A-Za-z0-9_=-]{1,200}$/;

const SUMMARY_FIELDS = 'number,title,url,state,isDraft,headRefName,baseRefName,statusCheckRollup';
const DETAIL_FIELDS = `${SUMMARY_FIELDS},body,author,createdAt,updatedAt,additions,deletions,baseRefOid,headRefOid,mergeable,mergeStateStatus,reviewDecision,labels,reviewRequests,files,comments,reviews`;
const login = (a: any): string => a?.login || 'ghost';

const toState = (pr: any): IdePrState => (pr.state === 'MERGED' ? 'merged' : pr.state === 'CLOSED' ? 'closed' : pr.isDraft ? 'draft' : 'open');

const FAILED = new Set(['FAILURE', 'CANCELLED', 'TIMED_OUT', 'ACTION_REQUIRED', 'STARTUP_FAILURE']);
export function toCheck(c: any): IdePrCheck {
  const name = c.name ?? c.context ?? c.workflowName ?? 'check';
  const url = c.detailsUrl ?? c.targetUrl ?? null;
  if (c.__typename === 'StatusContext') {
    return { name, url, status: c.state === 'SUCCESS' ? 'passing' : c.state === 'FAILURE' || c.state === 'ERROR' ? 'failing' : 'pending' };
  }
  if (c.status !== 'COMPLETED') return { name, url, status: 'pending' };
  const conclusion = c.conclusion ?? '';
  if (FAILED.has(conclusion)) return { name, url, status: 'failing' };
  return { name, url, status: conclusion === 'SKIPPED' || conclusion === 'NEUTRAL' ? 'skipped' : 'passing' };
}

export function rollup(checks: IdePrCheck[]): IdePrChecks {
  if (!checks.length) return 'none';
  if (checks.some((c) => c.status === 'failing')) return 'failing';
  return checks.some((c) => c.status === 'pending') ? 'pending' : 'passing';
}

const toSummary = (pr: any): IdePrSummary => ({
  number: pr.number, title: pr.title, url: pr.url, state: toState(pr), checks: rollup((pr.statusCheckRollup ?? []).map(toCheck)),
  headRefName: pr.headRefName, baseRefName: pr.baseRefName,
});

// The repository (and its host, for GitHub Enterprise) each project's PR lives in, learnt from a PR URL.
const repoByProject = new Map<string, { host: string; owner: string; name: string }>();
const parsePrUrl = (url: string) => {
  const m = /^https?:\/\/([^/]+)\/([^/]+)\/([^/]+)\/pull\/\d+/.exec(url);
  return m ? { host: m[1]!, owner: m[2]!, name: m[3]! } : null;
};
const rememberHost = (root: string, url: string) => { const p = parsePrUrl(url); if (p) repoByProject.set(root, p); };

/** The PR for the checked-out branch. `available: false` = gh is missing or not signed in. */
export async function lookupPullRequest(root: string, gh: GhRun = runGh): Promise<{ available: boolean; pr: IdePrSummary | null }> {
  const r = await gh(root, ['pr', 'view', '--json', SUMMARY_FIELDS]);
  if (r.code !== 0) return { available: /no pull requests found/i.test(r.stderr), pr: null };
  const pr = parseJson(r.stdout);
  if (!pr) return { available: false, pr: null };
  rememberHost(root, pr.url);
  return { available: true, pr: toSummary(pr) };
}

function graphql(root: string, query: string, strings: Record<string, string>, numbers: Record<string, number> = {}, gh: GhRun = runGh) {
  const args = ['api', 'graphql'];
  const host = repoByProject.get(root)?.host;
  if (host && host !== 'github.com') args.push('--hostname', host);
  args.push('-f', `query=${query}`);
  for (const [k, v] of Object.entries(strings)) args.push('-f', `${k}=${v}`);
  for (const [k, v] of Object.entries(numbers)) args.push('-F', `${k}=${v}`);
  return gh(root, args);
}

async function graphqlAction(run: ReturnType<GhRun>): Promise<IdeActionResult> {
  const r = await run;
  if (r.code !== 0) return { ok: false, error: errorText(r) };
  const body = parseJson(r.stdout);
  if (body?.errors?.length) return { ok: false, error: body.errors.map((e: any) => e.message).join('\n') };
  return { ok: true };
}

const EXTRAS_QUERY = `
query($owner: String!, $name: String!, $number: Int!) {
  repository(owner: $owner, name: $name) {
    viewerPermission
    mergeCommitAllowed
    squashMergeAllowed
    rebaseMergeAllowed
    pullRequest(number: $number) {
      viewerDidAuthor
      reviewThreads(first: 100) {
        nodes {
          id isResolved isOutdated path line originalLine diffSide viewerCanResolve viewerCanUnresolve viewerCanReply
          comments(first: 100) { nodes { id body createdAt url diffHunk author { login } } }
        }
      }
    }
  }
}`;

const toThreads = (extras: any): IdePrThread[] => (extras?.data?.repository?.pullRequest?.reviewThreads?.nodes ?? []).map((t: any) => {
  const comments = t.comments?.nodes ?? [];
  return {
    id: t.id, path: t.path, line: t.line ?? t.originalLine ?? null, side: t.diffSide === 'LEFT' ? 'left' : 'right',
    resolved: !!t.isResolved, outdated: !!t.isOutdated, canResolve: !!(t.isResolved ? t.viewerCanUnresolve : t.viewerCanResolve),
    canReply: !!t.viewerCanReply, diffHunk: comments[0]?.diffHunk ?? '',
    comments: comments.map((c: any) => ({ id: c.id, author: login(c.author), body: c.body, createdAt: c.createdAt, url: c.url ?? null })),
  };
});

/** Why this PR can't be merged right now, in the words the merge box shows; null when it can. */
export function mergeBlockReason(pr: any): string | null {
  if (pr.state === 'MERGED') return 'This pull request is already merged.';
  if (pr.state === 'CLOSED') return 'This pull request is closed.';
  if (pr.isDraft) return 'Draft pull requests can’t be merged — mark it ready for review first.';
  if (pr.mergeable === 'CONFLICTING' || pr.mergeStateStatus === 'DIRTY') return 'This branch has conflicts with the base branch.';
  switch (pr.mergeStateStatus) {
    case 'CLEAN': case 'HAS_HOOKS': return null;
    case 'BEHIND': return 'This branch is behind the base branch and must be updated first.';
    case 'BLOCKED':
      if (pr.reviewDecision === 'CHANGES_REQUESTED') return 'A reviewer requested changes.';
      if (pr.reviewDecision === 'REVIEW_REQUIRED') return 'A required approving review is missing.';
      return 'Blocked by the repository’s rules — required checks or reviews aren’t satisfied.';
    case 'UNSTABLE': return rollup((pr.statusCheckRollup ?? []).map(toCheck)) === 'pending' ? 'Checks are still running.' : 'Checks are failing.';
    default: return 'GitHub is still working out whether this can merge — refresh in a moment.';
  }
}

const CAN_MERGE = new Set(['ADMIN', 'MAINTAIN', 'WRITE']);
const hasCommit = async (root: string, oid: string) => isCommitHash(oid) && (await runGit(root, ['cat-file', '-e', `${oid}^{commit}`], { allowFailure: true })).code === 0;

/** The local merge-base..head range for the diff, fetching the PR's head once when it is missing. */
async function resolveDiffRange(root: string, pr: any): Promise<{ base: string; head: string } | null> {
  const present = async () => (await hasCommit(root, pr.baseRefOid)) && (await hasCommit(root, pr.headRefOid));
  if (!(await present())) {
    if (!validNumber(pr.number) || typeof pr.baseRefName !== 'string' || pr.baseRefName.startsWith('-')) return null;
    await runGit(root, ['fetch', '--quiet', 'origin', pr.baseRefName, `refs/pull/${pr.number}/head`], { allowFailure: true });
    if (!(await present())) return null;
  }
  const r = await runGit(root, ['merge-base', pr.baseRefOid, pr.headRefOid], { allowFailure: true });
  const base = r.stdout.trim();
  return r.code === 0 && base ? { base, head: pr.headRefOid } : null;
}

const REVIEW_STATES: Record<string, IdePrDetail['reviews'][number]['state']> = {
  APPROVED: 'approved', CHANGES_REQUESTED: 'changes-requested', COMMENTED: 'commented', DISMISSED: 'dismissed', PENDING: 'pending',
};
const REVIEW_DECISIONS: Record<string, IdePrDetail['reviewDecision']> = { APPROVED: 'approved', CHANGES_REQUESTED: 'changes-requested', REVIEW_REQUIRED: 'review-required' };

export async function getPullRequestDetail(root: string, number: number, gh: GhRun = runGh): Promise<{ ok: true; pr: IdePrDetail } | { ok: false; error: string }> {
  if (!validNumber(number)) return NOT_A_NUMBER as { ok: false; error: string };
  const view = await gh(root, ['pr', 'view', String(number), '--json', DETAIL_FIELDS]);
  if (view.code !== 0) return { ok: false, error: errorText(view) };
  const pr = parseJson(view.stdout);
  if (!pr) return { ok: false, error: 'Could not read the pull request from the GitHub CLI.' };
  rememberHost(root, pr.url);
  const repo = parsePrUrl(pr.url);
  const [extrasR, diff] = await Promise.all([
    repo ? graphql(root, EXTRAS_QUERY, { owner: repo.owner, name: repo.name }, { number }, gh) : Promise.resolve(null),
    resolveDiffRange(root, pr),
  ]);
  const extras = extrasR && extrasR.code === 0 ? parseJson(extrasR.stdout) : null;
  const repository = extras?.data?.repository;
  const mergeMethods: IdePrMergeMethod[] = [];
  if (repository?.squashMergeAllowed) mergeMethods.push('squash');
  if (repository?.mergeCommitAllowed) mergeMethods.push('merge');
  if (repository?.rebaseMergeAllowed) mergeMethods.push('rebase');
  let blockReason = mergeBlockReason(pr);
  if (blockReason === null) {
    if (!repository) blockReason = 'Couldn’t read the repository’s merge settings.';
    else if (!CAN_MERGE.has(repository.viewerPermission ?? '')) blockReason = 'You don’t have permission to merge in this repository.';
    else if (!mergeMethods.length) blockReason = 'This repository doesn’t allow any merge method.';
  }
  return { ok: true, pr: {
    ...toSummary(pr),
    body: pr.body ?? '', author: login(pr.author), createdAt: pr.createdAt, updatedAt: pr.updatedAt,
    additions: pr.additions ?? 0, deletions: pr.deletions ?? 0, reviewDecision: REVIEW_DECISIONS[pr.reviewDecision] ?? null,
    reviewers: (pr.reviewRequests ?? []).map((r: any) => r.login ?? r.slug ?? r.name ?? '').filter(Boolean),
    labels: (pr.labels ?? []).map((l: any) => l.name),
    checkList: (pr.statusCheckRollup ?? []).map(toCheck),
    comments: (pr.comments ?? []).map((c: any) => ({ id: c.id, author: login(c.author), body: c.body, createdAt: c.createdAt, url: c.url ?? null })),
    reviews: (pr.reviews ?? []).filter((r: any) => r.state !== 'PENDING' && (r.state !== 'COMMENTED' || String(r.body ?? '').trim() !== ''))
      .map((r: any) => ({ id: r.id, author: login(r.author), state: REVIEW_STATES[r.state] ?? 'commented', body: r.body ?? '', submittedAt: r.submittedAt ?? '' })),
    threads: toThreads(extras),
    files: (pr.files ?? []).map((f: any) => ({ path: f.path, additions: f.additions, deletions: f.deletions })),
    headOid: pr.headRefOid, diff, mergeMethods, mergeBlockReason: blockReason,
    viewerIsAuthor: repository?.pullRequest?.viewerDidAuthor === true,
  } };
}

/** The PR's patch: locally from the merge-base range when both commits are here, else from gh. */
export async function getPullRequestDiff(root: string, number: number, range?: { base: string; head: string } | null, gh: GhRun = runGh): Promise<{ ok: true; patch: string } | { ok: false; error: string }> {
  if (!validNumber(number)) return NOT_A_NUMBER as { ok: false; error: string };
  if (range && isCommitHash(range.base) && isCommitHash(range.head)) {
    const local = await runGit(root, ['diff', '--no-color', '--no-ext-diff', '-M', range.base, range.head], { allowFailure: true });
    if (local.code === 0) return { ok: true, patch: local.stdout };
  }
  const remote = await gh(root, ['pr', 'diff', String(number), '--color', 'never']);
  return remote.code === 0 ? { ok: true, patch: remote.stdout } : { ok: false, error: errorText(remote) };
}

const MAX_CHECK_LOGS = 5;
const LOG_TAIL_LINES = 150;
const LOG_EARLIER_ERROR_LINES = 30;
const LOG_MAX_BYTES = 16 * 1024;
const ERROR_LINE = /\b(error|failed|failure|exception|fatal|panic|traceback)\b|##\[error\]/i;

/** The end of a CI log plus the error lines before it, capped at 16 kB. */
export function excerptLog(raw: string): string {
  const lines = raw.replace(/\r/g, '').split('\n');
  const tailStart = Math.max(0, lines.length - LOG_TAIL_LINES);
  const earlier = lines.slice(0, tailStart).filter((l) => ERROR_LINE.test(l)).slice(-LOG_EARLIER_ERROR_LINES);
  const text = (earlier.length ? [...earlier, '… (earlier error lines above, end of log below) …', ...lines.slice(tailStart)] : lines.slice(tailStart)).join('\n').trim();
  return text.length > LOG_MAX_BYTES ? `…\n${text.slice(-LOG_MAX_BYTES)}` : text;
}

const ACTIONS_JOB_URL = /^https:\/\/([A-Za-z0-9.-]+)\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)\/actions\/runs\/\d+\/job\/(\d+)(?:[/?#]|$)/;
const SEGMENT_OK = (x: string) => x !== '.' && x !== '..';

/** Logs of up to five failing GitHub Actions checks (other CI → `log: null`). */
export function getPullRequestCheckLogs(root: string, checks: { name: string; url: string | null }[], gh: GhRun = runGh): Promise<{ name: string; url: string | null; log: string | null }[]> {
  return Promise.all(checks.slice(0, MAX_CHECK_LOGS).map(async (c) => {
    const job = c.url ? ACTIONS_JOB_URL.exec(c.url) : null;
    if (!job) return { ...c, log: null };
    const [, host, owner, name, jobId] = job;
    // Only the PR's own host (a check's URL comes from whoever posted the check), and no `.`/`..` path tricks.
    const known = repoByProject.get(root)?.host ?? 'github.com';
    if (host!.toLowerCase() !== known.toLowerCase() || !SEGMENT_OK(owner!) || !SEGMENT_OK(name!)) return { ...c, log: null };
    const args = ['api'];
    if (host !== 'github.com') args.push('--hostname', host!);
    args.push(`repos/${owner}/${name}/actions/jobs/${jobId}/logs`);
    const r = await gh(root, args);
    return { ...c, log: r.code === 0 ? excerptLog(r.stdout) : null };
  }));
}

/** A brief for an agent (review feedback, failing checks), kept in the repo's git dir so it is never committed. */
export async function writeAgentBrief(root: string, slug: string, content: string): Promise<{ ok: true; path: string } | { ok: false; error: string }> {
  const safe = String(slug).replace(/[^a-zA-Z0-9._-]/g, '-').slice(0, 80) || 'brief';
  const g = await runGit(root, ['rev-parse', '--absolute-git-dir'], { allowFailure: true });
  const dir = g.code === 0 && g.stdout.trim() ? path.join(g.stdout.trim(), 'yuri-ide', 'briefs') : path.join(os.tmpdir(), 'yuri-ide-briefs');
  try {
    await fsp.mkdir(dir, { recursive: true, mode: 0o700 });
    const file = path.join(dir, `${safe}.md`);
    await fsp.writeFile(file, String(content), 'utf8');
    return { ok: true, path: file };
  } catch (e) { return { ok: false, error: (e as Error).message }; }
}

export async function commentOnPullRequest(root: string, number: number, body: string, gh: GhRun = runGh): Promise<IdeActionResult> {
  if (!validNumber(number)) return NOT_A_NUMBER;
  if (!String(body).trim()) return { ok: false, error: 'Write a comment first' };
  return toAction(await gh(root, ['pr', 'comment', String(number), `--body=${body}`]));
}

export async function commentOnPullRequestLine(root: string, number: number, t: { commitId: string; path: string; line: number; side: 'left' | 'right'; body: string }, gh: GhRun = runGh): Promise<IdeActionResult> {
  if (!validNumber(number) || !validNumber(t.line)) return NOT_A_NUMBER;
  if (!isCommitHash(t.commitId) || typeof t.path !== 'string' || !t.path) return { ok: false, error: 'That line is not in this pull request.' };
  const repo = repoByProject.get(root);
  if (!repo) return { ok: false, error: 'The pull request’s repository isn’t known yet — refresh and try again.' };
  const args = ['api'];
  if (repo.host !== 'github.com') args.push('--hostname', repo.host);
  args.push(`repos/${repo.owner}/${repo.name}/pulls/${number}/comments`, '-f', `body=${t.body}`, '-f', `commit_id=${t.commitId}`, '-f', `path=${t.path}`,
    '-F', `line=${t.line}`, '-f', `side=${t.side === 'left' ? 'LEFT' : 'RIGHT'}`);
  return toAction(await gh(root, args));
}

export function replyToThread(root: string, threadId: string, body: string, gh: GhRun = runGh): Promise<IdeActionResult> {
  if (!THREAD_ID.test(threadId)) return Promise.resolve({ ok: false, error: 'Not a review thread' });
  return graphqlAction(graphql(root, `mutation($threadId: ID!, $body: String!) {
    addPullRequestReviewThreadReply(input: { pullRequestReviewThreadId: $threadId, body: $body }) { comment { id } }
  }`, { threadId, body }, {}, gh));
}

export function setThreadResolved(root: string, threadId: string, resolved: boolean, gh: GhRun = runGh): Promise<IdeActionResult> {
  if (!THREAD_ID.test(threadId)) return Promise.resolve({ ok: false, error: 'Not a review thread' });
  const op = resolved ? 'resolveReviewThread' : 'unresolveReviewThread';
  return graphqlAction(graphql(root, `mutation($threadId: ID!) { ${op}(input: { threadId: $threadId }) { thread { id } } }`, { threadId }, {}, gh));
}

const VERDICT_FLAGS = { approve: '--approve', 'request-changes': '--request-changes', comment: '--comment' } as const;
export async function reviewPullRequest(root: string, number: number, verdict: keyof typeof VERDICT_FLAGS, body: string, gh: GhRun = runGh): Promise<IdeActionResult> {
  if (!validNumber(number)) return NOT_A_NUMBER;
  const flag = VERDICT_FLAGS[verdict];
  if (!flag) return { ok: false, error: 'Pick approve, request changes or comment' };
  const args = ['pr', 'review', String(number), flag];
  if (String(body).trim()) args.push(`--body=${body}`);
  return toAction(await gh(root, args));
}

const MERGE_FLAGS = { squash: '--squash', merge: '--merge', rebase: '--rebase' } as const;
/** Merges after re-reading the PR's merge state (it may have changed since the panel loaded), pinned to that head. */
export async function mergePullRequest(root: string, number: number, method: IdePrMergeMethod, gh: GhRun = runGh): Promise<IdeActionResult> {
  if (!validNumber(number)) return NOT_A_NUMBER;
  const flag = MERGE_FLAGS[method];
  if (!flag) return { ok: false, error: 'Pick a merge method' };
  const view = await gh(root, ['pr', 'view', String(number), '--json', 'state,isDraft,mergeable,mergeStateStatus,reviewDecision,statusCheckRollup,headRefOid']);
  if (view.code !== 0) return { ok: false, error: errorText(view) };
  const facts = parseJson(view.stdout);
  if (!facts) return { ok: false, error: 'Could not read the pull request’s merge state.' };
  const blocked = mergeBlockReason(facts);
  if (blocked) return { ok: false, error: blocked };
  // Pinned to the head just checked: a push landing in between makes GitHub refuse instead of merging unseen commits.
  if (!isCommitHash(facts.headRefOid)) return { ok: false, error: 'Could not read the pull request’s head commit.' };
  return toAction(await gh(root, ['pr', 'merge', String(number), flag, '--match-head-commit', facts.headRefOid]));
}

const prLinkCache = new Map<string, { mtimeMs: number; size: number; urls: string[] }>();

/** PR URLs a Claude Code session opened (its transcript's `pr-link` records), cached by mtime/size. */
export async function sessionPullRequestUrls(cwd: string, resumeId: string, home: string = os.homedir()): Promise<string[]> {
  if (!/^[A-Za-z0-9-]{1,100}$/.test(resumeId)) return [];
  const file = path.join(home, '.claude', 'projects', claudeProjectSlug(cwd), `${resumeId}.jsonl`);
  let st;
  try { st = statSync(file); } catch { return []; }
  const cached = prLinkCache.get(file);
  if (cached && cached.mtimeMs === st.mtimeMs && cached.size === st.size) return cached.urls;
  const urls = await new Promise<string[]>((resolve) => {
    const found = new Set<string>();
    const stream = createReadStream(file, { encoding: 'utf8' });
    const rl = createInterface({ input: stream, crlfDelay: Infinity });
    rl.on('line', (line) => {
      if (!line.includes('"pr-link"')) return;
      try { const p = JSON.parse(line); if (p.type === 'pr-link' && typeof p.prUrl === 'string') found.add(p.prUrl); } catch { /* not a record */ }
    });
    const done = () => resolve([...found]);
    rl.on('close', done);
    stream.on('error', done);
  });
  prLinkCache.set(file, { mtimeMs: st.mtimeMs, size: st.size, urls });
  return urls;
}
