import { describe, expect, it } from 'vitest';

import { modelValidationIssues } from '../../../src/components/upstream-editor/data';
import {
  PRICING_FIELDS_BY_KIND,
  pricingEntryDraftsFor,
  pricingFieldRate,
  pricingFromDrafts,
  pricingIsValid,
  visiblePricingFields,
  withRate,
  withThresholdCoordinate,
} from '../../../src/components/upstream-editor/pricing-editor';
import type { ModelPricing } from '@floway-dev/pricing';

const baseOnly = (rates: Record<string, string>): ModelPricing => ({ entries: [{ rates }] });

describe('pricing editor model', () => {
  it('keeps sub-cent rates exact instead of rounding through a float', () => {
    const [draft] = pricingEntryDraftsFor(baseOnly({}));
    const field = PRICING_FIELDS_BY_KIND.generation.find(candidate => candidate.metric === 'input_tokens')!;

    const priced = withRate(draft!, field, '0.0028');
    expect(priced.rates.input_tokens).toBe('0.0000000028');
    expect(pricingFieldRate(priced, field)).toBe('0.0028');
  });

  it('keeps selectors and rates when editing an override', () => {
    const drafts = pricingEntryDraftsFor({
      entries: [
        { rates: { input_tokens: '1', output_tokens: '2' } },
        { selector: { serviceTier: 'priority' }, rates: { input_tokens: '3', output_tokens: '4' } },
      ],
    });
    const next = [drafts[0]!, withThresholdCoordinate(drafts[1]!, 'inputTokens', { operator: 'gte', value: 272_000 })];

    expect(pricingFromDrafts(next)).toEqual({
      entries: [
        { rates: { input_tokens: '1', output_tokens: '2' } },
        {
          selector: { serviceTier: 'priority', inputTokens: { operator: 'gte', value: 272_000 } },
          rates: { input_tokens: '3', output_tokens: '4' },
        },
      ],
    });
    expect(pricingIsValid(next, undefined)).toBe(true);
  });

  it('exposes input and prompt-caching fields for decision models without output', () => {
    expect(PRICING_FIELDS_BY_KIND.decision.map(field => field.metric)).toEqual([
      'input_tokens',
      'input_cache_read_tokens',
      'input_cache_write_tokens',
    ]);

    const [baseField, cacheReadField, cacheWriteField] = PRICING_FIELDS_BY_KIND.decision;
    const [base, override] = pricingEntryDraftsFor({
      entries: [
        { rates: {} },
        { selector: { inputTokens: { operator: 'gt', value: 272_000 } }, rates: {} },
      ],
    });
    const next = [
      withRate(withRate(withRate(base!, baseField!, '0.1'), cacheReadField!, '0.01'), cacheWriteField!, '0.125'),
      withRate(withRate(withRate(override!, baseField!, '0.2'), cacheReadField!, '0.02'), cacheWriteField!, '0.25'),
    ];
    expect(pricingFromDrafts(next)).toEqual({
      entries: [
        { rates: { input_tokens: '0.0000001', input_cache_read_tokens: '0.00000001', input_cache_write_tokens: '0.000000125' } },
        {
          selector: { inputTokens: { operator: 'gt', value: 272_000 } },
          rates: { input_tokens: '0.0000002', input_cache_read_tokens: '0.00000002', input_cache_write_tokens: '0.00000025' },
        },
      ],
    });
    expect(pricingIsValid(next, undefined)).toBe(true);
  });

  it('exposes image token pricing fields according to image endpoint and image output capabilities', () => {
    const [draft] = pricingEntryDraftsFor(baseOnly({}));
    expect(visiblePricingFields([draft!], 'generation', { hasImageEndpoint: false, supportsImageOutput: false }).map(field => field.metric)).toEqual([
      'input_tokens',
      'input_cache_read_tokens',
      'input_cache_write_tokens',
      'input_cache_write_1h_tokens',
      'output_tokens',
    ]);
    // Gemini image-output models bill output_image_tokens without requiring input_image_tokens.
    expect(visiblePricingFields([draft!], 'generation', { hasImageEndpoint: false, supportsImageOutput: true }).map(field => field.metric)).toEqual([
      'input_tokens',
      'input_cache_read_tokens',
      'input_cache_write_tokens',
      'input_cache_write_1h_tokens',
      'output_tokens',
      'output_image_tokens',
    ]);
    expect(visiblePricingFields([draft!], 'generation', { hasImageEndpoint: true, supportsImageOutput: true }).map(field => field.metric)).toEqual([
      'input_tokens',
      'input_cache_read_tokens',
      'input_cache_write_tokens',
      'input_cache_write_1h_tokens',
      'output_tokens',
      'input_image_tokens',
      'output_image_tokens',
    ]);
    expect(visiblePricingFields([draft!], 'generation', { hasImageEndpoint: true, supportsImageOutput: false }).map(field => field.metric)).toEqual([
      'input_tokens',
      'input_cache_read_tokens',
      'input_cache_write_tokens',
      'input_cache_write_1h_tokens',
      'output_tokens',
      'input_image_tokens',
    ]);
  });
  it('matches direct modelValidationIssues pricing checks against draft-compacted pricingIsValid', () => {
    const cases: Array<{ label: string; pricing: ModelPricing | undefined; valid: boolean }> = [
      { label: 'undefined pricing', pricing: undefined, valid: true },
      { label: 'empty catalog', pricing: { entries: [] }, valid: false },
      { label: 'empty base rates', pricing: baseOnly({}), valid: false },
      { label: 'valid base rates', pricing: baseOnly({ input_tokens: '0.000001', output_tokens: '0.000002' }), valid: true },
      {
        label: 'mismatched override metrics',
        pricing: {
          entries: [
            { rates: { input_tokens: '0.000001', output_tokens: '0.000002' } },
            { selector: { serviceTier: 'priority' }, rates: { input_tokens: '0.000003' } },
          ],
        },
        valid: false,
      },
      {
        label: 'base serviceTier in selector',
        pricing: {
          entries: [
            { rates: { input_tokens: '0.000001' } },
            { selector: { serviceTier: 'default' }, rates: { input_tokens: '0.000002' } },
          ],
        },
        valid: false,
      },
    ];
    for (const { label, pricing, valid } of cases) {
      const drafts = pricingEntryDraftsFor(pricing);
      expect(pricingIsValid(drafts, pricing), label).toBe(valid);
      const issues = modelValidationIssues({
        upstreamModelId: 'model-1',
        kind: 'generation',
        endpoints: { openaiChatCompletions: {} },
        ...(pricing !== undefined ? { pricing } : {}),
      }, 'custom');
      expect(!issues.some(issue => issue.field === 'pricing'), label).toBe(valid);
    }
  });
});
