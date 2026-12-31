import { describe, expect, test } from 'vitest';

import { IRAbsent } from '../../../src/ir/output/absent.ts';
import { createIRCollector } from '../../../src/ir/output/collector.ts';

describe('output IR accumulator', () => {

  test('enforces static append targets', () => {
    const collector = createIRCollector();
    collector.applyWrite({ type: 'write', kind: 'initialize', path: ['choices', 0], value: { items: [] } });
    collector.applyWrite({ type: 'write', kind: 'initialize', path: ['choices', 0, 'items', 0], value: { type: 'message', content: [] } });
    collector.applyWrite({ type: 'write', kind: 'initialize', path: ['choices', 0, 'items', 0, 'content', 0], value: { type: 'text', text: '' } });
    expect(() => collector.applyWrite({ type: 'write', kind: 'assign', path: ['choices', 0, 'items', 0, 'content', 0, 'text'], value: 'x' })).toThrow();
    expect(() => collector.applyWrite({ type: 'write', kind: 'append', path: ['choices', 0, 'items', 0, 'content', 0, 'text'], value: 1 } as any)).toThrow();
    collector.applyWrite({ type: 'write', kind: 'append', path: ['choices', 0, 'items', 0, 'content', 0, 'text'], value: 'x' });
    expect(collector.value(['choices', 0, 'items', 0, 'content', 0, 'text'])).toBe('x');

    collector.applyWrite({ type: 'write', kind: 'initialize', path: ['choices', 0, 'items', 1], value: { type: 'reasoning', content: [''] } });
    expect(() => collector.applyWrite({ type: 'write', kind: 'assign', path: ['choices', 0, 'items', 1, 'content', 0], value: 1 })).toThrow();
  });

  test('rejects undefined and only assigns IRAbsent to absent fields', () => {
    const collector = createIRCollector();
    expect(() => collector.applyWrite({ type: 'write', kind: 'assign', path: ['model'], value: IRAbsent })).toThrow();
    collector.applyWrite({ type: 'write', kind: 'initialize', path: ['choices', 0], value: { items: [] } });
    collector.applyWrite({ type: 'write', kind: 'initialize', path: ['choices', 0, 'items', 0], value: { type: 'function_call', name: 'f', arguments: '' } });
    expect(() => collector.applyWrite({ type: 'write', kind: 'assign', path: ['choices', 0, 'items', 0, 'call_id'], value: undefined as any })).toThrow();
    collector.applyWrite({ type: 'write', kind: 'assign', path: ['choices', 0, 'items', 0, 'call_id'], value: IRAbsent });
    expect(() => collector.applyWrite({ type: 'write', kind: 'assign', path: ['choices', 0, 'items', 0, 'call_id'], value: IRAbsent })).toThrow();
    expect(() => collector.applyWrite({ type: 'write', kind: 'assign', path: ['choices', 0, 'refusal_details'], value: { category: IRAbsent, explanation: null } as any })).toThrow();
    expect(() => collector.applyWrite({ type: 'write', kind: 'assign', path: ['choices', 0, 'refusal_details'], value: { category: undefined, explanation: null } as any })).toThrow();
    expect(() => collector.applyWrite({ type: 'write', kind: 'initialize', path: ['choices', 0, 'items', 1], value: { type: 'reasoning', summary: [IRAbsent] } })).toThrow();
  });

  test('preserves sparse array skipping, rejects explicit undefined elements and invalid union variants, and resolves discriminant paths', () => {
    const collector = createIRCollector();
    collector.applyWrite({ type: 'write', kind: 'initialize', path: ['choices', 0], value: { items: [] } });
    const sparseSummary: string[] = [];
    sparseSummary[1] = '';
    expect(collector.applyWrite({
      type: 'write',
      kind: 'initialize',
      path: ['choices', 0, 'items', 0],
      value: { type: 'reasoning', summary: sparseSummary } as any,
    })).toBe(true);
    collector.applyEvent({ type: 'item_end', choice: 0, item: 0 });

    expect(() => collector.applyWrite({
      type: 'write',
      kind: 'initialize',
      path: ['choices', 0, 'items', 1],
      value: { type: 'reasoning', summary: [undefined] } as any,
    })).toThrow('cannot contain undefined');

    expect(() => collector.applyWrite({
      type: 'write',
      kind: 'initialize',
      path: ['choices', 0, 'items', 1],
      value: { type: 'not_an_item' } as any,
    })).toThrow('unknown variant');

    collector.applyWrite({ type: 'write', kind: 'initialize', path: ['choices', 0, 'items', 1], value: { type: 'message', content: [] } });
    expect(collector.applyWrite({
      type: 'write',
      kind: 'assign',
      path: ['choices', 0, 'items', 1, 'type'],
      value: 'message',
    })).toBe(false);
    expect(() => collector.applyWrite({
      type: 'write',
      kind: 'assign',
      path: ['choices', 0, 'items', 1, 'type'],
      value: 123 as any,
    })).toThrow('must be a string');
  });

  test('rejects operations after part and item end', () => {
    const collector = createIRCollector();
    collector.applyWrite({ type: 'write', kind: 'initialize', path: ['choices', 0], value: { items: [] } });
    collector.applyWrite({ type: 'write', kind: 'initialize', path: ['choices', 0, 'items', 0], value: { type: 'message', content: [] } });
    collector.applyWrite({ type: 'write', kind: 'initialize', path: ['choices', 0, 'items', 0, 'content', 0], value: { type: 'text', text: '' } });
    collector.applyEvent({ type: 'part_end', choice: 0, item: 0, part: 0 });
    expect(() => collector.applyWrite({ type: 'write', kind: 'append', path: ['choices', 0, 'items', 0, 'content', 0, 'text'], value: 'late' })).toThrow();
    collector.applyEvent({ type: 'item_end', choice: 0, item: 0 });
    expect(() => collector.applyWrite({ type: 'write', kind: 'assign', path: ['choices', 0, 'items', 0, 'type'], value: 'message' })).toThrow();
  });

});
