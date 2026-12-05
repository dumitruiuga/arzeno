import { describe, expect, it } from 'vitest';
import { effectiveReasoningMode, reasoningModesFor } from '../src/types';

describe('reasoning levels offered in the picker', () => {
  it('offers only the levels the model accepts', () => {
    expect(reasoningModesFor(['xhigh', 'high', 'low', 'off'])).toEqual(['auto', 'off', 'low', 'high', 'xhigh']);
    expect(reasoningModesFor(['low', 'medium', 'high'])).toEqual(['auto', 'low', 'medium', 'high']);
    expect(reasoningModesFor(['none', 'low', 'medium', 'high'])).toEqual(['auto', 'off', 'low', 'medium', 'high']);
    expect(reasoningModesFor(undefined)).toBeUndefined();
    expect(reasoningModesFor(['max'])).toBeUndefined();
  });

  it('shows a choice the model does not take as the level actually sent', () => {
    const qwen4 = ['auto', 'off', 'low', 'high', 'xhigh'] as const;
    expect(effectiveReasoningMode('medium', [...qwen4])).toBe('high');
    expect(effectiveReasoningMode('low', [...qwen4])).toBe('low');
    expect(effectiveReasoningMode('off', ['auto', 'low', 'medium', 'high'])).toBe('low');
    expect(effectiveReasoningMode('xhigh', ['auto', 'off', 'low', 'medium', 'high'])).toBe('high');
    expect(effectiveReasoningMode('auto', [...qwen4])).toBe('auto');
  });
});
