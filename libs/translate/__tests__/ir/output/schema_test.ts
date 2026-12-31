import { describe, expect, test } from 'vitest';

import { createIRUnitQueue } from '../../../src/ir/output/builder.ts';
import { irEndedUnit, irItemPath, irPartPath, irRecordOwnerPaths, irUnitChain, irUnitPath, isIRItemPath, isIRPartPath, resolveIRPath } from '../../../src/ir/output/operation-paths.ts';

const root = {
  choices: [{
    items: [
      { type: 'message', content: [{ type: 'text', text: '' }, { type: 'audio', audio: {} }] },
      { type: 'reasoning', summary: [''], content: [''] },
      { type: 'function_call', name: 'f', arguments: '' },
      { type: 'custom_tool_call', name: 'c', input: '' },
    ],
  }],
};
const item = (index: number, ...rest: (string | number)[]) => ['choices', 0, 'items', index, ...rest];

describe('output IR schema queries', () => {
  test.each([
    [item(0, 'content', 0, 'text'), true],
    [item(0, 'content', 1, 'audio', 'media_type'), false],
    [item(3, 'input'), true],
    [item(2, 'input'), false],
  ])('append target at %j is %s', (path, expected) => {
    const node = resolveIRPath(path, root)?.node;
    expect(node?.kind === 'string' && node.append === true).toBe(expected);
  });

  test('a record belongs to its units, innermost first', () => {
    expect(irRecordOwnerPaths({ type: 'write', kind: 'append', path: item(0, 'content', 0, 'text'), value: 'x' }, root))
      .toEqual([item(0, 'content', 0), item(0), ['choices', 0]]);
    expect(irRecordOwnerPaths({ type: 'item_end', choice: 0, item: 1 }, root)).toEqual([item(1)]);
    expect(irRecordOwnerPaths({ type: 'ping' }, root)).toEqual([]);
  });

  test('unit paths and predicates are derived from the schema', () => {
    expect(isIRItemPath(item(0), root)).toBe(true);
    expect(isIRPartPath(item(0), root)).toBe(false);
    expect(isIRPartPath(item(0, 'content', 1), root)).toBe(true);
    expect(isIRPartPath(item(1, 'content', 0), root)).toBe(false);
    expect(irUnitChain(item(0, 'content', 1, 'audio', 'data'), root).map(unit => unit.kind)).toEqual(['choice', 'item', 'part']);
    expect(irItemPath(0, 3)).toEqual(item(3));
    expect(irPartPath(0, 0, 1)).toEqual(item(0, 'content', 1));
    expect(irUnitPath('choice', 2)).toEqual(['choices', 2]);
    expect(irEndedUnit({ type: 'part_end', choice: 0, item: 0, part: 1 })?.path).toEqual(item(0, 'content', 1));
    expect(() => irUnitPath('item', 0)).toThrow('take 2 indices');
  });

  test('unit queue dequeues in order without mutating payloads', () => {
    const unit = Object.freeze({ name: 'shared' });
    const first = createIRUnitQueue<{ readonly name: string }>();
    const second = createIRUnitQueue<{ readonly name: string }>();
    const next = { name: 'next' };
    first.enqueue(unit);
    first.enqueue(next);
    second.enqueue(unit);
    expect(first.head).toBe(unit);
    first.dropHead();
    expect(first.head).toBe(next);
    expect(second.head).toBe(unit);
    first.dropHead();
    expect(first.head).toBeUndefined();
  });
});
