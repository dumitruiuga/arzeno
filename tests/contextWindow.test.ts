import { describe, expect, it } from 'vitest';
import { resolveContextWindow } from '../src/types';

const settings = (maxContextK: number, modelContexts?: Record<string, number>) => ({
  activeProviderId: 'p',
  maxContextK,
  providers: [{ id: 'p', name: 'p', type: 'OpenAICompatible' as const, baseUrl: 'http://x', model: 'model-turbo', apiKey: '', modelContexts }]
});

describe('resolveContextWindow', () => {
  it('uses the model context when it is known, even if the fallback was changed', () => {
    expect(resolveContextWindow(settings(131, { 'model-turbo': 50176 }))).toEqual({ tokens: 50176, source: 'model' });
  });

  it('uses the fallback only for models of unknown size', () => {
    expect(resolveContextWindow(settings(131))).toEqual({ tokens: 131000, source: 'fallback' });
    expect(resolveContextWindow(settings(131, { 'other-model': 8192 }))).toEqual({ tokens: 131000, source: 'fallback' });
    expect(resolveContextWindow(settings(0))).toEqual({ tokens: 120000, source: 'fallback' });
  });
});
