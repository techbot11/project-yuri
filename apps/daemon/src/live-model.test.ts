import { describe, expect, it } from 'vitest';
import { handleForModel, liveModelsForVoice, toolsForModel } from './live-model';

const OLD = 'gemini-3.1-flash-live-preview';

describe('liveModelsForVoice', () => {
  it('keeps the configured models for a standard voice', () => {
    expect(liveModelsForVoice('Kore', [OLD])).toEqual([OLD]);
  });

  it('moves an extended voice to a model that has it', () => {
    expect(liveModelsForVoice('Kira', [OLD])).toEqual(['gemini-4-live']);
    expect(liveModelsForVoice('Kira', [])).toEqual(['gemini-4-live']);
  });

  it('respects a configured model that already has the voice', () => {
    expect(liveModelsForVoice('Kira', [OLD, 'gemini-live-1'])).toEqual(['gemini-live-1']);
  });
});

describe('toolsForModel', () => {
  const tools = [{ name: 'think' }];

  it('makes tools blocking only on models that would otherwise run them in the background', () => {
    expect(toolsForModel('gemini-4-live', tools)).toEqual([{ name: 'think', behavior: 'BLOCKING' }]);
    expect(toolsForModel(OLD, tools)).toEqual(tools);
    expect(tools).toEqual([{ name: 'think' }]);
  });
});

describe('handleForModel', () => {
  it('resumes only on the model that issued the handle', () => {
    const handle = { value: 'h1', model: OLD };
    expect(handleForModel(handle, OLD)).toBe('h1');
    expect(handleForModel(handle, 'gemini-4-live')).toBeUndefined();
    expect(handleForModel(null, OLD)).toBeUndefined();
  });
});
