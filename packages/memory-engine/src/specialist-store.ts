import { randomUUID } from 'node:crypto';
import { colorForId, DEFAULT_TIME_LIMIT, initialsFor, SPECIALIST_COLORS, SPECIALIST_TIME_LIMITS, type Specialist, type SpecialistInput } from '@yuri/shared-types';
import { getDb, type DB } from './db';

export interface SpecialistVersion {
  id: string;
  specialistId: string;
  snapshot: Specialist;
  changedBy: 'user' | 'yuri';
  reason: string;
  at: number;
}

const COLUMNS = `id, name, initials, good_at, instructions, agent, model, effort, permission,
  folders_json, connectors_json, skills_json, enabled, source_json, created_at, updated_at, changed_by, color, time_limit_min, auto_mode`;

/** Maps persisted JSON and SQLite booleans back to the shared contract. */
function mapRow(row: any): Specialist {
  return {
    id: row.id,
    name: row.name,
    initials: row.initials,
    goodAt: row.good_at,
    instructions: row.instructions,
    agent: row.agent,
    model: row.model,
    effort: row.effort,
    permission: row.permission,
    folders: JSON.parse(row.folders_json),
    connectors: JSON.parse(row.connectors_json),
    skills: JSON.parse(row.skills_json),
    color: colorForIdIfValid(row.color, row.id),
    timeLimitMin: timeLimitIfValid(row.time_limit_min),
    autoMode: !!row.auto_mode,
    enabled: !!row.enabled,
    source: row.source_json ? JSON.parse(row.source_json) : null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    changedBy: row.changed_by,
  };
}

function colorForIdIfValid(color: unknown, id: string): Specialist['color'] {
  return SPECIALIST_COLORS.some(({ id: known }) => known === color)
    ? color as Specialist['color']
    : colorForId(id);
}

/** Rows and snapshots from before the time limit existed read the default. */
function timeLimitIfValid(value: unknown): Specialist['timeLimitMin'] {
  return SPECIALIST_TIME_LIMITS.find((m) => m === value) ?? DEFAULT_TIME_LIMIT;
}

/** Snapshots from before a field existed read its default (auto mode: off). */
function withSnapshotColor(snapshot: Omit<Specialist, 'color' | 'timeLimitMin' | 'autoMode'> & { color?: unknown; timeLimitMin?: unknown; autoMode?: unknown }): Specialist {
  return { ...snapshot, color: colorForIdIfValid(snapshot.color, snapshot.id), timeLimitMin: timeLimitIfValid(snapshot.timeLimitMin), autoMode: snapshot.autoMode === true };
}

/** Synchronous persistence for the specialist roster and its undo history. */
export class SpecialistStore {
  constructor(private db: DB = getDb()) {}

  /** Returns the roster in the order names are shown to the user. */
  list(): Specialist[] {
    const rows = this.db.prepare('SELECT * FROM specialists ORDER BY name COLLATE NOCASE').all() as any[];
    // One corrupt row must not take the whole roster (and Yuri's prompt block) down with it.
    return rows.flatMap((row) => {
      try {
        return [mapRow(row)];
      } catch (err) {
        console.error(`[YURI:specialists] skipping unreadable specialist ${row.id}:`, err);
        return [];
      }
    });
  }

  get(id: string): Specialist | null {
    const row = this.db.prepare('SELECT * FROM specialists WHERE id = ?').get(id) as any;
    return row ? mapRow(row) : null;
  }

  /** Names match case-insensitively because Yuri may resolve what the user says aloud. */
  byName(name: string): Specialist | null {
    const row = this.db.prepare('SELECT * FROM specialists WHERE name = ? COLLATE NOCASE').get(name.trim()) as any;
    return row ? mapRow(row) : null;
  }

  create(input: SpecialistInput, by: 'user' | 'yuri', reason: string, source?: NonNullable<Specialist['source']>): Specialist {
    const now = Date.now();
    const id = `sp_${randomUUID()}`;
    const specialist: Specialist = {
      ...input,
      id,
      color: input.color ?? colorForId(id),
      timeLimitMin: input.timeLimitMin ?? DEFAULT_TIME_LIMIT,
      autoMode: input.autoMode ?? false,
      initials: input.initials?.trim().toUpperCase() || initialsFor(input.name),
      enabled: true,
      source: source ?? null,
      createdAt: now,
      updatedAt: now,
      changedBy: by,
    };
    const insert = this.db.prepare(
      `INSERT INTO specialists (${COLUMNS})
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );

    try {
      this.db.transaction(() => {
        insert.run(
          specialist.id, specialist.name, specialist.initials, specialist.goodAt, specialist.instructions,
          specialist.agent, specialist.model, specialist.effort, specialist.permission,
          JSON.stringify(specialist.folders), JSON.stringify(specialist.connectors), JSON.stringify(specialist.skills),
          1, specialist.source ? JSON.stringify(specialist.source) : null, now, now, by, specialist.color, specialist.timeLimitMin,
          specialist.autoMode ? 1 : 0,
        );
        this.saveVersion(specialist, by, reason, now);
      })();
    } catch (error) {
      this.rethrowNameConflict(error);
    }
    return specialist;
  }

  /** Stores the prior state so Undo restores what the user saw before this save. */
  update(
    id: string,
    patch: Partial<SpecialistInput> & { enabled?: boolean },
    by: 'user' | 'yuri',
    reason: string,
    /** The imported file this save was reviewed from (its new hash), so "Changed on disk" clears. */
    source?: NonNullable<Specialist['source']>,
  ): Specialist | null {
    const previous = this.get(id);
    if (!previous) return null;

    const updatedAt = Math.max(Date.now(), previous.updatedAt + 1);
    const next: Specialist = {
      ...previous,
      ...patch,
      id,
      enabled: patch.enabled ?? previous.enabled,
      source: source ?? previous.source,
      createdAt: previous.createdAt,
      updatedAt,
      changedBy: by,
    };
    const update = this.db.prepare(
      `UPDATE specialists SET name = ?, initials = ?, good_at = ?, instructions = ?, agent = ?,
       model = ?, effort = ?, permission = ?, folders_json = ?, connectors_json = ?, skills_json = ?,
       enabled = ?, updated_at = ?, changed_by = ?, color = ?, time_limit_min = ?, auto_mode = ?, source_json = ? WHERE id = ?`,
    );

    try {
      this.db.transaction(() => {
        this.saveVersion(previous, by, reason, updatedAt);
        update.run(
          next.name, next.initials, next.goodAt, next.instructions, next.agent, next.model, next.effort,
          next.permission, JSON.stringify(next.folders), JSON.stringify(next.connectors),
          JSON.stringify(next.skills), next.enabled ? 1 : 0, updatedAt, by, next.color, next.timeLimitMin, next.autoMode ? 1 : 0,
          next.source ? JSON.stringify(next.source) : null, id,
        );
      })();
    } catch (error) {
      this.rethrowNameConflict(error);
    }
    return next;
  }

  /** Reinstates a deleted row while keeping its original identity and source metadata. */
  restore(snapshot: Specialist, by: 'user' | 'yuri', reason: string): Specialist {
    const latest = this.db.prepare('SELECT MAX(at) AS at FROM specialist_versions WHERE specialist_id = ?').get(snapshot.id) as { at: number | null };
    const now = Math.max(Date.now(), snapshot.updatedAt + 1, (latest.at ?? 0) + 1);
    const specialist: Specialist = { ...snapshot, updatedAt: now, changedBy: by };
    this.db.transaction(() => {
      this.db.prepare(
        `INSERT INTO specialists (${COLUMNS}) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        specialist.id, specialist.name, specialist.initials, specialist.goodAt, specialist.instructions,
        specialist.agent, specialist.model, specialist.effort, specialist.permission,
        JSON.stringify(specialist.folders), JSON.stringify(specialist.connectors), JSON.stringify(specialist.skills),
        specialist.enabled ? 1 : 0, specialist.source ? JSON.stringify(specialist.source) : null,
        specialist.createdAt, specialist.updatedAt, by, specialist.color ?? colorForId(specialist.id), timeLimitIfValid(specialist.timeLimitMin),
        specialist.autoMode === true ? 1 : 0,
      );
      this.saveVersion(specialist, by, reason, now);
    })();
    return specialist;
  }

  delete(id: string): boolean {
    return this.db.prepare('DELETE FROM specialists WHERE id = ?').run(id).changes > 0;
  }

  /** Returns newest saved states first. */
  versions(id: string, limit = 100): SpecialistVersion[] {
    const rows = this.db.prepare(
      'SELECT * FROM specialist_versions WHERE specialist_id = ? ORDER BY at DESC LIMIT ?',
    ).all(id, limit) as any[];
    return rows.map((row) => this.mapVersion(row));
  }

  version(versionId: string): SpecialistVersion | null {
    const row = this.db.prepare('SELECT * FROM specialist_versions WHERE id = ?').get(versionId) as any;
    return row ? this.mapVersion(row) : null;
  }

  versionsSince(since: number, changedBy?: 'user' | 'yuri'): SpecialistVersion[] {
    const rows = changedBy
      ? this.db.prepare('SELECT * FROM specialist_versions WHERE at >= ? AND changed_by = ? ORDER BY at DESC').all(since, changedBy)
      : this.db.prepare('SELECT * FROM specialist_versions WHERE at >= ? ORDER BY at DESC').all(since);
    return (rows as any[]).map((row) => this.mapVersion(row));
  }

  /** Prunes snapshots past the retention window specified by the caller. */
  pruneVersions(olderThanMs: number, now = Date.now()): number {
    return this.db.prepare('DELETE FROM specialist_versions WHERE at < ?').run(now - olderThanMs).changes;
  }

  private saveVersion(specialist: Specialist, by: 'user' | 'yuri', reason: string, at: number): void {
    this.db.prepare(
      `INSERT INTO specialist_versions (id, specialist_id, snapshot_json, changed_by, reason, at)
       VALUES (?, ?, ?, ?, ?, ?)`,
    ).run(`spv_${randomUUID()}`, specialist.id, JSON.stringify(specialist), by, reason, at);
  }

  private mapVersion(row: any): SpecialistVersion {
    return {
      id: row.id,
      specialistId: row.specialist_id,
      snapshot: withSnapshotColor(JSON.parse(row.snapshot_json)),
      changedBy: row.changed_by,
      reason: row.reason,
      at: row.at,
    };
  }

  private rethrowNameConflict(error: unknown): never {
    if (/UNIQUE constraint failed: specialists\.name/i.test(String(error))) {
      throw new Error('Specialist name must be unique');
    }
    throw error;
  }
}
