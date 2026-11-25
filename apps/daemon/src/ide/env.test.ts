import { describe, expect, it } from 'vitest';
import { ideChildEnv } from './env';

describe('ideChildEnv', () => {
  it('drops YURI_* except YURI_IDE_*, GEMINI_* and GOOGLE_API_KEY; keeps PATH; sets AGENT_WATCH_SKIP=1; own vars win', () => {
    const env = ideChildEnv(
      { PATH: '/bin', YURI_DAEMON_TOKEN: 't', YURI_BRAIN_TOKEN: 'b', YURI_IDE_KEEP: 'k', GEMINI_API_KEY: 'g', GOOGLE_API_KEY: 'x', HOME: '/h' },
      { YURI_IDE_SESSION_ID: 's1', HOME: '/other' },
    );
    expect(env).toEqual({ PATH: '/bin', YURI_IDE_KEEP: 'k', HOME: '/other', AGENT_WATCH_SKIP: '1', YURI_IDE_SESSION_ID: 's1' });
  });
});
