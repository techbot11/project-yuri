import * as path from 'node:path';
import type { ToolResult } from '@yuri/shared-types';
import type { SpecialistService } from './service';
import { specialistRightsNeed, type ApprovalNeed } from '../approvals';
import { levelSupport } from './validate';

export interface YuriSpecialistToolsDeps {
  svc: SpecialistService;
  approvals: {
    ask(req: ApprovalNeed): Promise<'yes' | 'no' | 'timeout' | 'no_window'>;
  };
  speak?: (line: string) => void;
}

const idOf = (args: Record<string, unknown>) => String(args.id ?? '').trim();
const given = (v: unknown) =>
  v !== undefined &&
  v !== null &&
  v !== '' &&
  !(typeof v === 'object' && !Array.isArray(v) && Object.keys(v as object).length === 0);

function ok(name: string, result: unknown): ToolResult {
  return { id: crypto.randomUUID(), name, success: true, result };
}

function err(name: string, error: string): ToolResult {
  return { id: crypto.randomUUID(), name, success: false, error };
}

export function makeYuriSpecialistTools(d: YuriSpecialistToolsDeps) {
  const { svc, approvals, speak } = d;

  return {
    async create(input: unknown, reason: string): Promise<ToolResult> {
      try {
        const inp = (input && typeof input === 'object' && !Array.isArray(input) ? { ...input } : {}) as Record<string, unknown>;
        const name = String(inp.name ?? '').trim();
        const agent = inp.agent ? String(inp.agent) : 'claude';
        const requestedPermission = inp.permission ? String(inp.permission) : undefined;

        // Default permission is readonly (or ask if readonly not supported)
        let permission = requestedPermission;
        if (!permission) {
          // Check agent facts to decide default
          const agents = await (svc as any).agents();
          const facts = agents.find((a: any) => a.agent === agent);
          const support = levelSupport(facts);
          permission = support.readonly.ok ? 'readonly' : 'ask';
        }

        let downgraded = false;
        const connectors = Array.isArray(inp.connectors) ? inp.connectors.map(String) : [];
        // Only a real boolean counts: a model's "true" or 1 is dropped, never read as on.
        if (typeof inp.autoMode !== 'boolean') delete inp.autoMode;
        const auto = inp.autoMode === true;
        if (permission === 'edits' || connectors.length || auto) {
          const folders = Array.isArray(inp.folders) ? inp.folders.map(String) : [];
          const need = specialistRightsNeed(name, folders, { edits: permission === 'edits', connectors, auto });
          const answer = await approvals.ask(need);
          if (answer !== 'yes') {
            if (permission === 'edits') {
              const agents = await (svc as any).agents();
              const facts = agents.find((a: any) => a.agent === agent);
              const support = levelSupport(facts);
              permission = support.readonly.ok ? 'readonly' : 'ask';
            }
            inp.connectors = [];
            if (auto) inp.autoMode = false;
            downgraded = true;
          }
        }

        const toCreate = {
          ...inp,
          name,
          agent,
          permission,
        };

        const res = await svc.create(toCreate, 'yuri', reason || 'created');
        if (!res.ok) {
          const firstErr = Object.values(res.errors)[0] || 'Could not create specialist';
          return err('create_specialist', firstErr);
        }

        const spec = res.specialist;
        const msg = `Done — Yuri created the ${spec.name} (${spec.agent}, ${spec.permission})${downgraded ? ' (rights not confirmed, saved as ' + spec.permission + ')' : ''}. Tell the user in one sentence.`;
        speak?.(`I've created the ${spec.name}.`);
        return ok('create_specialist', msg);
      } catch (e: any) {
        return err('create_specialist', String(e?.message ?? e));
      }
    },

    async update(
      id: string | undefined,
      name: string | undefined,
      patch: unknown,
      reason: string,
    ): Promise<ToolResult> {
      try {
        let specialist = id ? svc.get(id) : undefined;
        if (!specialist && name) {
          specialist = svc.byName(name) ?? undefined;
        }
        if (!specialist && id) {
          // Try id as name if not found by id
          specialist = svc.byName(id) ?? undefined;
        }
        if (!specialist) {
          return err('update_specialist', `I don't have a specialist called "${id || name}".`);
        }

        const p = (patch && typeof patch === 'object' && !Array.isArray(patch) ? { ...patch } : {}) as Record<string, unknown>;
        const clean: Record<string, unknown> = {};
        for (const [k, v] of Object.entries(p)) {
          if (given(v)) clean[k] = v;
        }

        // Anything that widens what a specialist may do needs the user's on-screen yes, not only raising it to
        // `edits`: on an `edits` specialist new folders or another agent widen where it writes unasked, and a
        // new connector at any level lets it read that account. A no keeps those fields as they were.
        let downgraded = false;
        const resolved = (list: string[]) => list.map((f) => path.resolve(f));
        const raising = clean.permission === 'edits' && specialist.permission !== 'edits';
        const willEdit = (clean.permission ?? specialist.permission) === 'edits';
        const folders = Array.isArray(clean.folders) ? clean.folders.map(String) : specialist.folders;
        const newFolders = resolved(folders).filter((f) => !resolved(specialist.folders).includes(f));
        const newConnectors = Array.isArray(clean.connectors)
          ? clean.connectors.map(String).filter((c) => !specialist.connectors.includes(c))
          : [];
        const newAgent = typeof clean.agent === 'string' && clean.agent !== specialist.agent ? clean.agent : undefined;
        const widerEdits = raising || (willEdit && (newFolders.length > 0 || newAgent !== undefined));
        // Auto mode lets commands run with no card: turning it ON widens, like `edits`. Only a real boolean counts.
        if (typeof clean.autoMode !== 'boolean') delete clean.autoMode;
        const autoOn = clean.autoMode === true && !specialist.autoMode;
        // In auto mode commands run with no card, so more folders, another agent (Claude's are sandboxed, the
        // others are not) or a higher level widens what runs unasked, exactly as they do for `edits`.
        const autoAfter = clean.autoMode === true || (specialist.autoMode && clean.autoMode !== false);
        const LEVEL = { readonly: 0, ask: 1, edits: 2 } as const;
        const raised = typeof clean.permission === 'string' && (LEVEL[clean.permission as keyof typeof LEVEL] ?? 0) > LEVEL[specialist.permission];
        const widerAuto = autoAfter && (autoOn || newFolders.length > 0 || newAgent !== undefined || raised);
        if (widerEdits || newConnectors.length || widerAuto) {
          const need = specialistRightsNeed(specialist.name, folders, {
            edits: widerEdits, connectors: newConnectors, ...((widerEdits || widerAuto) && newAgent ? { agent: newAgent } : {}), auto: widerAuto,
          });
          const answer = await approvals.ask(need);
          if (answer !== 'yes') {
            if (raising) delete clean.permission; // keep existing level
            if (widerEdits && newFolders.length) delete clean.folders;
            if (widerEdits && newAgent) { delete clean.agent; delete clean.model; delete clean.effort; }
            if (newConnectors.length) delete clean.connectors;
            if (autoOn) delete clean.autoMode;
            if (widerAuto) {
              if (raised) delete clean.permission;
              if (newFolders.length) delete clean.folders;
              if (newAgent) { delete clean.agent; delete clean.model; delete clean.effort; }
            }
            downgraded = true;
          }
        }

        const res = await svc.update(specialist.id, clean, 'yuri', reason || 'updated');
        if (!res.ok) {
          const firstErr = Object.values(res.errors)[0] || 'Could not update specialist';
          return err('update_specialist', firstErr);
        }

        const updated = res.specialist;
        const msg = `Done — Yuri changed the ${updated.name}: ${reason || 'updated'}${downgraded ? ' (the wider rights were not confirmed, so those fields were kept as they were)' : ''}. Tell the user in one sentence.`;
        speak?.(`I've updated the ${updated.name}.`);
        return ok('update_specialist', msg);
      } catch (e: any) {
        return err('update_specialist', String(e?.message ?? e));
      }
    },

    async retire(idOrName: string, reason: string): Promise<ToolResult> {
      try {
        let specialist = svc.get(idOrName);
        if (!specialist) {
          specialist = svc.byName(idOrName);
        }
        if (!specialist) {
          return err('retire_specialist', `I don't have a specialist called "${idOrName}".`);
        }

        const okDisabled = svc.setEnabled(specialist.id, false, 'yuri');
        if (!okDisabled) {
          return err('retire_specialist', `Could not retire ${specialist.name}.`);
        }

        const msg = `Done — Yuri retired the ${specialist.name}. Tell the user in one sentence.`;
        speak?.(`I've retired the ${specialist.name}.`);
        return ok('retire_specialist', msg);
      } catch (e: any) {
        return err('retire_specialist', String(e?.message ?? e));
      }
    },
  };
}
