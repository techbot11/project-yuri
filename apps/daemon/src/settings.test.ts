import { describe, it, expect } from 'vitest';
import { DEFAULT_CONFIG, DEFAULT_SYSTEM_PROMPT, type YuriConfig } from '@yuri/shared-types';
import { applySettings, importEnvOnce, parseHarnessSetting, settingsDto } from './settings';

const fresh = (): YuriConfig => structuredClone({ ...DEFAULT_CONFIG, ai: { ...DEFAULT_CONFIG.ai } });

describe('importEnvOnce', () => {
  it('copies only values the file lacks, and stamps the file', () => {
    const { raw, imported, changed } = importEnvOnce(
      { voice: { language: 'gu-IN' } },
      { YURI_LANGUAGE: 'en-US', YURI_PORT: '9700', YURI_OPENCODE_PORT: '4917', YURI_PROJECT_DIRS: '/a, /b', YURI_PROVIDER: 'gemini' },
      123,
    );
    expect(changed).toBe(true);
    expect(raw.voice.language).toBe('gu-IN'); // the file wins
    expect(raw.server.port).toBe(9700);
    expect(raw.opencode).toEqual({ port: 4917 });
    expect(raw.projectDirs).toEqual(['/a', '/b']);
    expect(raw.envImportedAt).toBe(123);
    expect(imported.sort()).toEqual(['YURI_OPENCODE_PORT', 'YURI_PORT', 'YURI_PROJECT_DIRS']);
  });

  it('runs once: a stamped file is never touched again', () => {
    const r = importEnvOnce({ envImportedAt: 1 }, { YURI_PORT: '9700' });
    expect(r.changed).toBe(false);
    expect(r.raw).toEqual({ envImportedAt: 1 });
  });

  it('imports the thinker pin as one unit and skips invalid ports', () => {
    const { raw, imported } = importEnvOnce({}, { YURI_THINK_PROVIDER: 'openai', YURI_THINK_MODEL: 'gpt-5', YURI_PORT: 'abc' });
    expect(raw.ai.thinker).toEqual({ providerID: 'openai', modelID: 'gpt-5' });
    expect(raw.server).toBeUndefined();
    expect(imported).not.toContain('YURI_PORT');
    // A pin already in the file is not half-overwritten by env.
    const kept = importEnvOnce({ ai: { thinker: { providerID: 'anthropic' } } }, { YURI_THINK_MODEL: 'gpt-5' });
    expect(kept.raw.ai.thinker).toEqual({ providerID: 'anthropic' });
  });
});

describe('applySettings', () => {
  it('validates harness settings and clears them', () => {
    expect(parseHarnessSetting(true)).toEqual({ ok: true, harness: true });
    expect(parseHarnessSetting({ enabled: false, budget: { maxCostUsd: 12, thinkMaxCostUsd: 1, jobMaxCostUsd: 2, timeoutMs: 10_000 } })).toEqual({ ok: true, harness: { enabled: false, budget: { maxCostUsd: 12, thinkMaxCostUsd: 1, jobMaxCostUsd: 2, timeoutMs: 10_000 } } });
    for (const invalid of [
      { extra: true }, { budget: { other: 1 } }, { enabled: 'yes' }, { budget: { maxCostUsd: NaN } },
      { budget: { maxCostUsd: -1 } }, { budget: { maxCostUsd: '2' } }, { budget: { timeoutMs: 9999 } },
    ]) expect(parseHarnessSetting(invalid).ok).toBe(false);
    expect(parseHarnessSetting(null)).toEqual({ ok: true, harness: null });
    expect(parseHarnessSetting(false)).toEqual({ ok: true, harness: null });
    const c = fresh();
    expect(applySettings(c, { harness: { budget: { maxCostUsd: NaN } } }).errors).toHaveLength(1);
    expect(c.ai.harness).toBeUndefined();
    expect(applySettings(c, { harness: { budget: { maxCostUsd: 10 } } }).errors).toEqual([]);
    expect(c.ai.harness).toEqual({ budget: { maxCostUsd: 10 } });
    applySettings(c, { harness: null });
    expect(c.ai.harness).toBeUndefined();
  });

  it('saves the awareness switches and shows them back; a non-boolean is refused', () => {
    const c = fresh();
    expect(settingsDto(c).awareness).toEqual({ enabled: true, urls: false });
    const r = applySettings(c, { awareness: { urls: true } });
    expect(r).toMatchObject({ errors: [], awareness: true });
    expect(settingsDto(c).awareness).toEqual({ enabled: true, urls: true });
    expect(applySettings(c, { awareness: { enabled: false } }).awareness).toBe(true);
    expect(c.awareness?.enabled).toBe(false);
    const bad = applySettings(c, { awareness: { urls: 'on' as unknown as boolean } });
    expect(bad.errors).toHaveLength(1);
    expect(bad.awareness).toBe(false);
    expect(applySettings(c, { awareness: { enabled: false } }).awareness).toBe(false);
  });

  it('applies voice changes and asks for a voice reconnect', () => {
    const c = fresh();
    const r = applySettings(c, { voice: { language: 'gu-IN', voiceName: 'Aoede' } });
    expect(r).toMatchObject({ errors: [], reconnectVoice: true, restart: [] });
    expect(settingsDto(c).voice).toMatchObject({ language: 'gu-IN', voiceName: 'Aoede' });
  });

  it('accepts the extended-library voice Kira', () => {
    const c = fresh();
    expect(applySettings(c, { voice: { voiceName: 'Kira' } })).toMatchObject({ errors: [], reconnectVoice: true });
    expect(c.voice.voiceName).toBe('Kira');
  });

  it('resets an emptied prompt to the default', () => {
    const c = fresh();
    c.voice.systemPrompt = 'custom';
    applySettings(c, { voice: { systemPrompt: '   ' } });
    expect(c.voice.systemPrompt).toBe(DEFAULT_SYSTEM_PROMPT);
  });

  it('marks ports for a restart, and clears the opencode port back to automatic', () => {
    const c = fresh();
    expect(applySettings(c, { server: { port: 9700 }, opencode: { port: '4917' } }).restart).toEqual(['daemon port', 'opencode port']);
    expect(c.opencode).toEqual({ port: 4917 });
    applySettings(c, { opencode: { port: '' } });
    expect(c.opencode).toEqual({});
    expect(applySettings(c, { opencode: { port: '' } }).restart).toEqual([]);
  });

  it('keeps valid fields when another is invalid, and says why', () => {
    const c = fresh();
    const r = applySettings(c, { server: { port: 80 }, voice: { language: 'English please', voiceName: 'Puck' } });
    expect(r.errors).toHaveLength(2);
    expect(c.server.port).toBe(9600);
    expect(c.voice.voiceName).toBe('Puck');
  });

  it('sets, rejects and clears ai.brain', () => {
    const c = fresh();
    const brain = { primary: { agent: 'claude' } };
    expect(applySettings(c, { brain }).brain).toBe(true);
    expect(c.ai.brain).toEqual(brain);
    expect(settingsDto(c).brain).toEqual(brain);
    expect(applySettings(c, { brain: { primary: { agent: 'gemini' } } }).errors).toHaveLength(1);
    expect(c.ai.brain).toEqual(brain);
    expect(applySettings(c, { brain: null }).brain).toBe(true);
    expect(c.ai.brain).toBeUndefined();
  });

  it('sets and clears the thinker pin', () => {
    const c = fresh();
    expect(applySettings(c, { thinker: { providerID: 'openai', modelID: 'gpt-5' } }).thinker).toBe(true);
    expect(c.ai.thinker).toEqual({ providerID: 'openai', modelID: 'gpt-5' });
    applySettings(c, { thinker: { providerID: '', modelID: '' } });
    expect(c.ai.thinker).toBeUndefined();
    expect(applySettings(c, { thinker: { modelID: '--evil' } }).errors).toHaveLength(1);
  });

  // opencode lists OpenRouter's "latest" aliases as ~vendor/model — picked from the
  // Settings dropdown, they must save (a leading '-' still must not: it reads as a flag).
  it('accepts opencode model ids that start with ~', () => {
    const c = fresh();
    const r = applySettings(c, { thinker: { providerID: 'openrouter', modelID: '~anthropic/claude-sonnet-latest' } });
    expect(r.errors).toEqual([]);
    expect(c.ai.thinker).toEqual({ providerID: 'openrouter', modelID: '~anthropic/claude-sonnet-latest' });
  });
});
