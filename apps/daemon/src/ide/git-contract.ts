// apps/daemon/src/ide/git-contract.ts
//
// Phase 3's half of the IDE WS contract (dispatched from ws-contract.ts, answered by `ide_result`): the Git
// panel, worktrees, pull requests, plain terminals and project scripts. git / gh outcomes ({ok:false, …}) are
// DATA the UI shows; an unknown project or a malformed request fails the request itself.
//
// UI → daemon ({projectId} unless noted):
//   ide_git_stage_all · ide_git_commit {message, amend?} · ide_git_generate_message · ide_git_push {setUpstream}
//   ide_git_pull · ide_git_fetch · ide_git_branches · ide_git_checkout {branch, create?, remote?} · ide_git_graph {limit}
//   ide_git_commit_files {hash} · ide_git_stash_list · ide_git_stash_push {message?} · ide_git_stash_apply|pop|drop {ref}
//   ide_worktrees_list · ide_worktrees_suggest · ide_worktrees_create {branch, newBranch, base?} → {project, setupCommand, copied}
//   ide_worktrees_remove {force?} (projectId = the worktree project) · ide_worktrees_sync {projectId | null}
//   ide_pr_lookup · ide_pr_session_links {sessionIds} (no projectId) · ide_pr_detail {number} · ide_pr_diff {number, range?}
//   ide_pr_check_logs {checks} · ide_pr_write_brief {slug, content} · ide_pr_comment {number, body}
//   ide_pr_line_comment {number, commitId, path, line, side, body} · ide_pr_reply {threadId, body}
//   ide_pr_resolve {threadId, resolved} · ide_pr_review {number, verdict, body} · ide_pr_merge {number, method}
//   ide_terminals_create {name?, cwd?, command?, scriptName?} · ide_terminals_open|restart|remove {id} · ide_terminals_rename {id, name}
//   ide_scripts_read

import type { IdePrMergeMethod } from '@yuri/shared-types';
import { generateCommitMessage } from './git/commit-message';
import {
  checkout, commit, commitFiles, fetchAll, getGraph, listBranches, listStash, pull, push, stageAll, stashApply, stashDrop, stashPop, stashPush,
} from './git/git';
import { listWorktrees, suggestWorktree } from './git/worktree';
import {
  commentOnPullRequest, commentOnPullRequestLine, getPullRequestCheckLogs, getPullRequestDetail, getPullRequestDiff, lookupPullRequest,
  mergePullRequest, replyToThread, reviewPullRequest, sessionPullRequestUrls, setThreadResolved, writeAgentBrief,
} from './github';
import { readProjectScripts } from './scripts';
import { IdeError, type IdeService } from './service';

export const GIT_TYPES: ReadonlySet<string> = new Set([
  'ide_git_stage_all', 'ide_git_commit', 'ide_git_generate_message', 'ide_git_push', 'ide_git_pull', 'ide_git_fetch', 'ide_git_branches',
  'ide_git_checkout', 'ide_git_graph', 'ide_git_commit_files', 'ide_git_stash_list', 'ide_git_stash_push', 'ide_git_stash_apply',
  'ide_git_stash_pop', 'ide_git_stash_drop',
  'ide_worktrees_list', 'ide_worktrees_suggest', 'ide_worktrees_create', 'ide_worktrees_remove', 'ide_worktrees_sync',
  'ide_pr_lookup', 'ide_pr_session_links', 'ide_pr_detail', 'ide_pr_diff', 'ide_pr_check_logs', 'ide_pr_write_brief', 'ide_pr_comment',
  'ide_pr_line_comment', 'ide_pr_reply', 'ide_pr_resolve', 'ide_pr_review', 'ide_pr_merge',
  'ide_terminals_create', 'ide_terminals_open', 'ide_terminals_restart', 'ide_terminals_remove', 'ide_terminals_rename',
  'ide_scripts_read',
]);

const str = (v: unknown): string => (typeof v === 'string' ? v : '');
const num = (v: unknown): number => (typeof v === 'number' ? v : NaN);

/** Runs one Phase 3 request; the caller turns the value (or the throw) into `ide_result`. */
export async function gitRequest(svc: IdeService, p: any): Promise<unknown> {
  const type = p.type as string;
  // Requests that name something other than a project.
  switch (type) {
    case 'ide_pr_session_links': {
      const ids = Array.isArray(p.sessionIds) ? p.sessionIds.filter((x: unknown): x is string => typeof x === 'string').slice(0, 500) : [];
      const want = ids.length ? new Set(ids) : null;
      const out: Record<string, string[]> = {};
      await Promise.all(svc.state().sessions.filter((s) => !want || want.has(s.id)).map(async (s) => {
        out[s.id] = s.adapterId === 'claude' && s.resumeId ? await sessionPullRequestUrls(s.cwd, s.resumeId).catch(() => []) : [];
      }));
      return out;
    }
    case 'ide_worktrees_sync': await svc.syncWorktrees(p.projectId ? str(p.projectId) : null); return true;
    case 'ide_terminals_open': return svc.openTerminal(str(p.id));
    case 'ide_terminals_restart': await svc.restartTerminal(str(p.id)); return true;
    case 'ide_terminals_remove': await svc.removeTerminal(str(p.id)); return true;
    case 'ide_terminals_rename': svc.renameTerminal(str(p.id), str(p.name)); return true;
  }

  const projectId = str(p.projectId);
  const project = svc.state().projects.find((x) => x.id === projectId);
  if (!project) throw new IdeError('not_found', 'Project not found');
  const root = project.path;
  switch (type) {
    case 'ide_git_stage_all': await stageAll(root); return true;
    case 'ide_git_commit': return commit(root, str(p.message), { amend: p.amend === true });
    case 'ide_git_generate_message': return generateCommitMessage(root);
    case 'ide_git_push': return push(root, p.setUpstream === true);
    case 'ide_git_pull': return pull(root);
    case 'ide_git_fetch': return fetchAll(root);
    case 'ide_git_branches': return listBranches(root);
    case 'ide_git_checkout': return checkout(root, str(p.branch), { create: p.create === true, ...(typeof p.remote === 'string' ? { remote: p.remote } : {}) });
    case 'ide_git_graph': return getGraph(root, num(p.limit));
    case 'ide_git_commit_files': return commitFiles(root, str(p.hash));
    case 'ide_git_stash_list': return listStash(root);
    case 'ide_git_stash_push': return stashPush(root, typeof p.message === 'string' ? p.message : undefined);
    case 'ide_git_stash_apply': return stashApply(root, str(p.ref));
    case 'ide_git_stash_pop': return stashPop(root, str(p.ref));
    case 'ide_git_stash_drop': return stashDrop(root, str(p.ref));

    case 'ide_worktrees_list': return listWorktrees(root);
    case 'ide_worktrees_suggest': return suggestWorktree(project.parentProjectId ? svc.state().projects.find((x) => x.id === project.parentProjectId)?.path ?? root : root);
    case 'ide_worktrees_create': return svc.createWorktree(projectId, { branch: str(p.branch), newBranch: p.newBranch !== false, ...(str(p.base) ? { base: str(p.base) } : {}) });
    case 'ide_worktrees_remove': await svc.removeWorktreeProject(projectId, p.force === true); return true;

    case 'ide_pr_lookup': return lookupPullRequest(root);
    case 'ide_pr_detail': return getPullRequestDetail(root, num(p.number));
    case 'ide_pr_diff': return getPullRequestDiff(root, num(p.number), p.range && typeof p.range === 'object' ? { base: str(p.range.base), head: str(p.range.head) } : null);
    case 'ide_pr_check_logs': {
      const checks = (Array.isArray(p.checks) ? p.checks : []).filter((c: any) => c && typeof c.name === 'string')
        .map((c: any) => ({ name: c.name as string, url: typeof c.url === 'string' ? c.url : null }));
      return getPullRequestCheckLogs(root, checks);
    }
    case 'ide_pr_write_brief': return writeAgentBrief(root, str(p.slug), str(p.content));
    case 'ide_pr_comment': return commentOnPullRequest(root, num(p.number), str(p.body));
    case 'ide_pr_line_comment':
      return commentOnPullRequestLine(root, num(p.number), { commitId: str(p.commitId), path: str(p.path), line: num(p.line), side: p.side === 'left' ? 'left' : 'right', body: str(p.body) });
    case 'ide_pr_reply': return replyToThread(root, str(p.threadId), str(p.body));
    case 'ide_pr_resolve': return setThreadResolved(root, str(p.threadId), p.resolved === true);
    case 'ide_pr_review': return reviewPullRequest(root, num(p.number), p.verdict, str(p.body));
    case 'ide_pr_merge': return mergePullRequest(root, num(p.number), str(p.method) as IdePrMergeMethod);

    case 'ide_terminals_create':
      return svc.createTerminal({ projectId, name: str(p.name) || undefined, cwd: str(p.cwd) || undefined, command: str(p.command) || undefined, scriptName: str(p.scriptName) || undefined });
    case 'ide_scripts_read': return readProjectScripts(root, { packageManagerOverride: project.packageManager });
    default: throw new IdeError('bad_request', `Unknown request ${type}`);
  }
}
