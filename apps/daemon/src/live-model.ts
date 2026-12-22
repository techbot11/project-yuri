import { EXTENDED_LIVE_VOICES } from '@yuri/shared-types';

/**
 * Live models with Gemini's extended voice library. Any other model closes the session on such a
 * voice (1007 "No matching speaker voice found").
 */
const EXTENDED_VOICE_MODELS = ['gemini-4-live', 'gemini-live-1'];

/**
 * What an extended voice runs on when no configured model has it. Not gemini-live-1: its free tier
 * is 20 sessions a day, 5 a minute (gemini-4-live has no such limit), so reconnects would mute her.
 */
const EXTENDED_VOICE_DEFAULT = 'gemini-4-live';

/** The Live models to use for a voice: the configured ones, unless the voice needs the extended library. */
export function liveModelsForVoice(voiceName: string, configured: string[]): string[] {
  if (!(EXTENDED_LIVE_VOICES as readonly string[]).includes(voiceName)) return configured;
  const capable = configured.filter((m) => EXTENDED_VOICE_MODELS.includes(m));
  return capable.length > 0 ? capable : [EXTENDED_VOICE_DEFAULT];
}

/**
 * These models run tools in the background unless told otherwise, so she could talk past a call
 * before its answer. gemini-3.1-flash-live-preview always waits and does not take `behavior`, so it
 * is only set where it is needed.
 */
export function toolsForModel(model: string, declarations: Array<Record<string, unknown>>): Array<Record<string, unknown>> {
  if (!EXTENDED_VOICE_MODELS.includes(model)) return declarations;
  return declarations.map((d) => ({ ...d, behavior: 'BLOCKING' }));
}

/** A resumption handle belongs to the model that issued it; another one answers "session history not found". */
export function handleForModel(handle: { value: string; model: string } | null, model: string): string | undefined {
  return handle?.model === model ? handle.value : undefined;
}
