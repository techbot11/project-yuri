import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { IdeSettings, IdeTask, IdeTaskMember, IdeTaskMessage, IdeTaskRole } from '@yuri/shared-types';
import { buildHarnessBrief } from './harness';
import { TaskLog } from './log';
import { buildLeadPrompt, buildMemberPrompt, frameMessage } from './prompt';
import { BUILT_IN_ROLES, LEAD_ROLE, missingSkills, resolveRoster, roleLaunchProfile, rosterForTask, sanitizeTaskRoles, seedTaskRoles, skillMatches } from './roles';

const tmp: string[] = [];
const mk = (prefix: string) => { const d = fs.mkdtempSync(path.join(os.tmpdir(), prefix)); tmp.push(d); return d; };
afterEach(() => { for (const d of tmp.splice(0)) fs.rmSync(d, { recursive: true, force: true }); });

const settings = (over: Partial<IdeSettings> = {}): IdeSettings => ({
  activeProjectId: null, activeSessionId: null, activeGroupId: null, defaultView: 'chat', chatDefaults: {}, taskRoles: [], taskRolesDisabledByProject: {}, ...over,
});
const custom: IdeTaskRole = { id: 'role-x', name: 'docs', label: 'Docs', description: 'Writes docs', systemPrompt: 'You write docs.', writes: true, requiredSkills: [], resources: [], enabled: true };
const task: IdeTask = { id: 'k_1', projectId: 'p', title: 'T', brief: 'Add a flag', status: 'running', approvalMode: 'gated', roleIds: [], leadSessionId: null, summary: null, createdAt: 0, endedAt: null, endedReason: null };

describe('roles', () => {
  it('seeds missing built-ins and keeps custom roles', () => {
    expect(seedTaskRoles(undefined).map((r) => r.name)).toEqual(['orchestrator', 'planner', 'architect', 'builder', 'reviewer', 'tester']);
    const seeded = seedTaskRoles([custom]);
    expect(seeded[0]).toEqual(custom);
    expect(seeded).toHaveLength(7);
    expect(BUILT_IN_ROLES.filter((r) => r.writes).map((r) => r.name)).toEqual(['builder']);
  });

  it('sanitize drops duplicate names and keeps built-in names', () => {
    const out = sanitizeTaskRoles([
      { id: 'builtin-builder', name: 'renamed', writes: false, enabled: false, description: '  ' },
      { id: 'a', name: 'Builder' },
      { id: 'b', name: ' QA ', label: '', systemPrompt: 'p' },
      { id: 'b', name: 'other' },
      'junk',
    ])!;
    expect(out.map((r) => [r.id, r.name])).toEqual([['builtin-builder', 'builder'], ['b', 'qa']]);
    expect(out[0]).toMatchObject({ writes: false, enabled: false, builtIn: true });
    expect(out[0]!.description.length).toBeGreaterThan(10);   // blank description falls back to the shipped one
    expect(out[1]).toMatchObject({ label: 'qa', systemPrompt: 'p', requiredSkills: [], resources: [], enabled: true });
    expect(sanitizeTaskRoles('nope')).toBeUndefined();
  });

  it('resolveRoster keeps the lead even when disabled', () => {
    const s = settings({ taskRoles: seedTaskRoles([{ ...BUILT_IN_ROLES[0]!, enabled: false }]), taskRolesDisabledByProject: { root: ['builtin-planner'] } });
    const names = resolveRoster(s, 'root').map((r) => r.name);
    expect(names).toContain(LEAD_ROLE);
    expect(names).not.toContain('planner');
    expect(resolveRoster(s, 'other').map((r) => r.name)).toContain('planner');
    expect(rosterForTask(s, ['builtin-tester', 'nope']).map((r) => r.name)).toEqual(['tester']);
  });

  it('read-only roles cannot edit', () => {
    expect(roleLaunchProfile(BUILT_IN_ROLES.find((r) => r.name === 'builder')!)).toEqual({ permissionMode: 'auto' });
    expect(roleLaunchProfile(BUILT_IN_ROLES.find((r) => r.name === 'reviewer')!)).toEqual({ permissionMode: 'auto', disallowedTools: ['Edit', 'Write', 'NotebookEdit'] });
  });

  it('skill matching uses the name after the colon', () => {
    expect(skillMatches('superpowers:tdd', 'TDD')).toBe(true);
    expect(skillMatches('tdd', 'plugin:tdd')).toBe(true);
    expect(skillMatches('tdd', 'tdd-x')).toBe(false);
    expect(skillMatches('', 'x')).toBe(false);
    const m = { skillsRequired: ['a:review', 'lint'], skillsSeen: ['review'] } as IdeTaskMember;
    expect(missingSkills(m)).toEqual(['lint']);
  });
});

describe('prompts', () => {
  it('lead prompt states the roster, the max members and gated mode', () => {
    const roster = seedTaskRoles(undefined);
    const p = buildLeadPrompt({ task, spec: roster[0]!, roster, harness: '## What this repository gives you\n- x', maxMembers: 8 });
    expect(p).toContain('`builder` (edits files)');
    expect(p).toContain('`reviewer` (read-only)');
    expect(p).not.toContain('`orchestrator`');
    expect(p).toContain('8 members in total');
    expect(p).toContain('This task is GATED');
    expect(p).toContain('Add a flag');
    expect(p).toContain('What this repository gives you');
  });

  it('member prompt names who it reports to', () => {
    const roster = seedTaskRoles(undefined);
    const builder = roster.find((r) => r.name === 'builder')!;
    const p = buildMemberPrompt({ task: { ...task, approvalMode: 'autonomous' }, spec: { ...builder, requiredSkills: ['tdd'], resources: ['docs/'] }, roster, charter: 'Wire the flag', reportsToLabel: 'Lead (orchestrator)' });
    expect(p).toContain('You report to **Lead (orchestrator)**');
    expect(p).toContain('Wire the flag');
    expect(p).toContain('AUTONOMOUSLY');
    expect(p).toContain('`tdd`');
    expect(p).toContain('- docs/');
    expect(p).not.toContain('`builder` (edits files)');   // you cannot hire your own role from the list
  });

  it('frames a message with sender, kind and files', () => {
    const f = frameMessage({ fromLabel: 'Lead (orchestrator)', kind: 'question', body: 'ready?', artifacts: ['a.ts'] });
    expect(f).toContain('from: Lead (orchestrator)   kind: question');
    expect(f).toContain('files: a.ts');
  });
});

describe('harness', () => {
  it('lists skills and docs', async () => {
    const proj = mk('ide-h-');
    const home = mk('ide-home-');
    fs.mkdirSync(path.join(proj, '.claude', 'skills', 'deploy'), { recursive: true });
    fs.mkdirSync(path.join(home, '.claude', 'skills', 'mine'), { recursive: true });
    fs.mkdirSync(path.join(proj, 'docs'));
    fs.writeFileSync(path.join(proj, 'docs', 'guide.md'), '');
    fs.writeFileSync(path.join(proj, 'docs', 'img.png'), '');
    fs.writeFileSync(path.join(proj, 'CLAUDE.md'), '');
    const brief = await buildHarnessBrief(proj, home);
    expect(brief).toContain('Skills in this repo: deploy');
    expect(brief).toContain('Your own skills: mine');
    expect(brief).toContain('CLAUDE.md');
    expect(brief).toContain('docs/guide.md');
    expect(brief).not.toContain('img.png');
    expect(await buildHarnessBrief(mk('ide-empty-'), mk('ide-home2-'))).toBe('');
  });
});

describe('log', () => {
  it('appends, caps the body and reads back in order', async () => {
    const dir = path.join(mk('ide-log-'), 'tasks');
    const seen: IdeTaskMessage[] = [];
    const log = new TaskLog(dir, (m) => seen.push(m));
    log.append({ taskId: 'k_abcd', kind: 'brief', body: 'hi' });
    log.append({ taskId: 'k_abcd', kind: 'note', from: 'm_1', to: 'm_2', body: 'x'.repeat(9000), artifacts: Array.from({ length: 50 }, (_, i) => `f${i}`) });
    await log.flush();
    const back = await log.read('k_abcd');
    expect(back.map((m) => m.kind)).toEqual(['brief', 'note']);
    expect(back[1]!.body.endsWith('\n… [truncated]')).toBe(true);
    expect(back[1]!.body.length).toBeLessThan(8100);
    expect(back[1]!.artifacts).toHaveLength(40);
    expect(seen).toHaveLength(2);
    expect(fs.statSync(path.join(dir, 'k_abcd.jsonl')).mode & 0o777).toBe(0o600);
    expect(fs.statSync(dir).mode & 0o777).toBe(0o700);
    expect(await log.read('k_none')).toEqual([]);
  });

  it('refuses a task id with a slash', async () => {
    const log = new TaskLog(path.join(mk('ide-log2-'), 'tasks'), () => {});
    expect(() => log.append({ taskId: 'k_../x', kind: 'note', body: 'x' })).toThrow();
    await expect(log.read('../etc')).resolves.toEqual([]);
  });
});
