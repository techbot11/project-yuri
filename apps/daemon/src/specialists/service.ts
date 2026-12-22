import { pickColor, type Specialist, type SpecialistInput } from '@yuri/shared-types';
import type { SpecialistStore } from '@yuri/memory-engine';
import type { ActivityKind, ActivityStatus } from '../activity-log';
import { validateSpecialistInput } from '@yuri/shared-types';
import { checkAgainstAgent, levelSupport, runRefusal, type AgentFacts } from './validate';

export interface ActivityEntryInput {
  kind: ActivityKind;
  status: Extract<ActivityStatus, 'ok' | 'info'>;
  title: string;
  detail?: string;
}

export interface SpecialistServiceDeps {
  store: SpecialistStore;
  agents: () => Promise<AgentFacts[]>;
  projectDirs: () => string[];
  connected: () => string[];
  activity: (event: ActivityEntryInput) => void;
  onChange: () => void;
}

type MutationResult = { ok: true; specialist: Specialist } | { ok: false; errors: Record<string, string> };
const DAY = 24 * 60 * 60 * 1000;

export class SpecialistService {
  private readonly store: SpecialistStore;
  private readonly agents: SpecialistServiceDeps['agents'];
  private readonly projectDirs: SpecialistServiceDeps['projectDirs'];
  private readonly connected: SpecialistServiceDeps['connected'];
  private readonly activity: SpecialistServiceDeps['activity'];
  private readonly onChange: SpecialistServiceDeps['onChange'];

  constructor(deps: SpecialistServiceDeps) {
    this.store = deps.store;
    this.agents = deps.agents;
    this.projectDirs = deps.projectDirs;
    this.connected = deps.connected;
    this.activity = deps.activity;
    this.onChange = deps.onChange;
  }

  list(): Specialist[] { return this.store.list(); }
  enabled(): Specialist[] { return this.store.list().filter((specialist) => specialist.enabled); }
  get(id: string): Specialist | null { return this.store.get(id); }
  byName(name: string): Specialist | null { return this.store.byName(name); }

  async create(input: unknown, by: 'user' | 'yuri', reason: string, source?: NonNullable<Specialist['source']>): Promise<MutationResult> {
    const parsed = validateSpecialistInput(input);
    if (!parsed.ok) return parsed;
    const errors = await this.validate(parsed.value);
    if (Object.keys(errors).length) return { ok: false, errors };
    try {
      const value = { ...parsed.value, color: parsed.value.color ?? pickColor(this.enabled().map((item) => item.color)) };
      const specialist = this.store.create(value, by, reason, source);
      this.recordMutation(by, `created the ${specialist.name} (${this.agentLabel(specialist.agent)}, ${specialist.permission})`, reason);
      this.onChange();
      return { ok: true, specialist };
    } catch (error) {
      return { ok: false, errors: { name: error instanceof Error ? error.message : 'Could not save specialist' } };
    }
  }

  async update(
    id: string,
    patch: unknown,
    by: 'user' | 'yuri',
    reason: string,
    source?: NonNullable<Specialist['source']>,
  ): Promise<MutationResult> {
    const current = this.store.get(id);
    if (!current) return { ok: false, errors: { id: 'Specialist not found' } };
    const filtered = cleanPatch(patch);
    const merged = { ...current, ...filtered };
    const parsed = validateSpecialistInput(merged);
    if (!parsed.ok) return parsed;
    const errors = await this.validate(parsed.value);
    if (Object.keys(errors).length) return { ok: false, errors };
    try {
      const specialist = this.store.update(id, { ...parsed.value, enabled: typeof filtered.enabled === 'boolean' ? filtered.enabled : undefined }, by, reason, source);
      if (!specialist) return { ok: false, errors: { id: 'Specialist not found' } };
      this.recordMutation(by, `changed the ${specialist.name}: ${reason}`, reason);
      this.onChange();
      return { ok: true, specialist };
    } catch (error) {
      return { ok: false, errors: { name: error instanceof Error ? error.message : 'Could not save specialist' } };
    }
  }

  setEnabled(id: string, enabled: boolean, by: 'user' | 'yuri'): boolean {
    const current = this.store.get(id);
    if (!current || current.enabled === enabled) return false;
    const result = this.store.update(id, { enabled }, by, enabled ? 'enabled' : 'disabled');
    if (!result) return false;
    this.recordMutation(by, `${enabled ? 'enabled' : 'disabled'} the ${result.name}`, enabled ? 'enabled' : 'disabled');
    this.onChange();
    return true;
  }

  remove(id: string): boolean {
    const specialist = this.store.get(id);
    if (!specialist || !this.store.delete(id)) return false;
    this.recordMutation('user', `retired the ${specialist.name}`, 'retired');
    this.onChange();
    return true;
  }

  undo(versionId: string): { ok: true; specialist: Specialist | null } | { ok: false; error: string } {
    const version = this.store.version(versionId);
    if (!version) return { ok: false, error: 'That change is no longer available' };
    // The creation version is the only one stamped at the specialist's own createdAt (later
    // versions are stamped at a strictly later updatedAt); a reason is free text and proves nothing.
    if (version.at === version.snapshot.createdAt) {
      this.store.delete(version.specialistId);
      this.recordMutation('user', `undid adding the ${version.snapshot.name}`, 'undo');
      this.onChange();
      return { ok: true, specialist: null };
    }
    const snapshot = version.snapshot;
    const current = this.store.get(snapshot.id);
    const patch = {
      name: snapshot.name,
      initials: snapshot.initials,
      goodAt: snapshot.goodAt,
      instructions: snapshot.instructions,
      agent: snapshot.agent,
      model: snapshot.model,
      effort: snapshot.effort,
      permission: snapshot.permission,
      folders: snapshot.folders,
      connectors: snapshot.connectors,
      skills: snapshot.skills,
      color: snapshot.color,
      timeLimitMin: snapshot.timeLimitMin,
      autoMode: snapshot.autoMode,
      enabled: snapshot.enabled,
    };
    const specialist = current
      ? this.store.update(snapshot.id, patch, 'user', 'undo')
      : this.store.restore(snapshot, 'user', 'undo');
    if (specialist) this.recordMutation('user', `restored the ${specialist.name}`, 'undo');
    this.onChange();
    return { ok: true, specialist };
  }

  changedByYuri(sinceMs: number): Array<{ versionId: string; specialistId: string; name: string; reason: string; at: number }> {
    const cutoff = Math.max(sinceMs, Date.now() - 7 * DAY);
    return this.store.versionsSince(cutoff, 'yuri').map((version) => ({
      versionId: version.id,
      specialistId: version.specialistId,
      name: version.snapshot.name,
      reason: version.reason,
      at: version.at,
    }));
  }

  async refusal(specialist: Specialist): Promise<string | null> {
    const facts = (await this.agents()).find((agent) => agent.agent === specialist.agent);
    return runRefusal(specialist, facts);
  }

  private async validate(input: SpecialistInput): Promise<Record<string, string>> {
    const agents = await this.agents();
    return checkAgainstAgent(input, agents.find((agent) => agent.agent === input.agent), this.projectDirs(), this.connected());
  }

  private recordMutation(by: 'user' | 'yuri', action: string, reason: string): void {
    this.activity({
      kind: 'system',
      status: by === 'yuri' ? 'ok' : 'info',
      title: by === 'yuri' ? `Yuri ${action}` : `You ${action}`,
      detail: reason || undefined,
    });
  }

  private agentLabel(agent: Specialist['agent']): string {
    return agent === 'opencode' ? 'opencode' : agent === 'claude' ? 'Claude Code' : 'Antigravity';
  }
}

function cleanPatch(patch: unknown): Record<string, any> {
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) return {};
  return Object.fromEntries(Object.entries(patch).filter(([key, value]) => {
    if (value === null || value === undefined) return false;
    if (typeof value === 'string' && !value.trim()) return false;
    if (value && typeof value === 'object' && !Array.isArray(value) && Object.keys(value).length === 0) return false;
    return ['name', 'initials', 'goodAt', 'instructions', 'agent', 'model', 'effort', 'permission', 'folders', 'connectors', 'skills', 'color', 'timeLimitMin', 'autoMode', 'enabled'].includes(key);
  }));
}
