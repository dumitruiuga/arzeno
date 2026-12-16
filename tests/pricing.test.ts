import { describe, expect, it } from 'vitest';
import { estimateCostUsd, lookupTablePrice, normalizeModelName, resolveModelPrice } from '../src/utils/Pricing';

describe('Pricing', () => {
  describe('normalizeModelName', () => {
    it('strips vendor prefixes', () => {
      expect(normalizeModelName('openai/gpt-4o')).toBe('gpt-4o');
      expect(normalizeModelName('anthropic.claude-3.5-sonnet')).toBe('claude-3.5-sonnet');
      expect(normalizeModelName('google/gemini-2.5-pro')).toBe('gemini-2.5-pro');
    });

    it('lowercases and trims', () => {
      expect(normalizeModelName('GPT-4O')).toBe('gpt-4o');
      expect(normalizeModelName('  Claude-3.5-Sonnet  ')).toBe('claude-3.5-sonnet');
    });
  });

  describe('lookupTablePrice', () => {
    it('finds exact matches', () => {
      const price = lookupTablePrice('gpt-4o');
      expect(price).toBeDefined();
      expect(price?.input).toBe(2.5);
      expect(price?.output).toBe(10);
    });

    it('finds prefix matches for variants', () => {
      const price = lookupTablePrice('gpt-4o-mini');
      expect(price).toBeDefined();
      expect(price?.input).toBe(0.15);
    });

    it('returns undefined for unknown models', () => {
      expect(lookupTablePrice('unknown-model-xyz')).toBeUndefined();
    });
  });

  describe('resolveModelPrice', () => {
    it('prefers saved price over table', () => {
      const saved = { 'gpt-4o': { input: 99, output: 99 } };
      const price = resolveModelPrice('gpt-4o', saved);
      expect(price?.input).toBe(99);
    });

    it('falls back to table when no saved price', () => {
      const price = resolveModelPrice('gpt-4o');
      expect(price?.input).toBe(2.5);
    });

    it('returns undefined for unknown model with no saved price', () => {
      expect(resolveModelPrice('unknown-model')).toBeUndefined();
    });
  });

  describe('estimateCostUsd', () => {
    it('calculates cost correctly', () => {
      const cost = estimateCostUsd('gpt-4o', 1000, 500);
      expect(cost).toBeDefined();
      // 1000 tokens input at $2.5/M = $0.0025; 500 tokens output at $10/M = $0.005; total = $0.0075
      expect(cost).toBeCloseTo(0.0075, 4);
    });

    it('returns undefined for unknown model', () => {
      expect(estimateCostUsd('unknown-model', 1000, 500)).toBeUndefined();
    });

    it('handles zero tokens', () => {
      const cost = estimateCostUsd('gpt-4o', 0, 0);
      expect(cost).toBe(0);
    });
  });
});
