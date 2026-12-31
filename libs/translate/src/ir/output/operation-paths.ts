import type { IREvent, IRPath, IRRecord } from './records.ts';
import { irSchema, type IRObjectNode, type IRSchemaNode, type IRUnionNode, type IRUnitKind } from './schema.ts';

export const irPathKey = (path: IRPath): string => JSON.stringify(path);

export const valueAt = (root: unknown, path: IRPath): unknown => {
  let value = root;
  for (const key of path) {
    if (typeof value !== 'object' || value === null || !Object.hasOwn(value, key)) return undefined;
    value = (value as Record<string | number, unknown>)[key];
  }
  return value;
};

const variantOf = (union: IRUnionNode, value: unknown): IRObjectNode | undefined => {
  const tag = typeof value === 'object' && value !== null ? (value as Record<string, unknown>)[union.discriminant] : undefined;
  return typeof tag === 'string' && Object.hasOwn(union.cases, tag) ? union.cases[tag] : undefined;
};

export const unionVariantNode = (node: IRSchemaNode, value: unknown): IRSchemaNode | undefined => {
  const unwrapped = node.kind === 'nullable' ? node.of : node;
  return unwrapped.kind === 'union' ? variantOf(unwrapped, value) : unwrapped;
};

export interface IRUnit {
  readonly kind: IRUnitKind;
  readonly path: IRPath;
}

export const resolveIRPath = (
  path: IRPath,
  root: unknown,
): { readonly node: IRSchemaNode; readonly units: readonly IRUnit[] } | undefined => {
  let node: IRSchemaNode = irSchema;
  let value = root;
  const units: IRUnit[] = [];
  const step = (current: IRSchemaNode, key: string | number, currentValue: unknown): IRSchemaNode | undefined => {
    const unwrapped = current.kind === 'nullable' ? current.of : current;
    if (unwrapped.kind === 'union' && key === unwrapped.discriminant) return { kind: 'string' };
    const actual = unionVariantNode(current, currentValue);
    if (actual?.kind === 'array') return typeof key === 'number' ? actual.of : undefined;
    return actual?.kind === 'object' && typeof key === 'string' && Object.hasOwn(actual.fields, key)
      ? actual.fields[key]
      : undefined;
  };
  for (let i = 0; i < path.length; i++) {
    const key = path[i];
    const next = step(node, key, value);
    if (next === undefined) return undefined;
    node = next;
    value = typeof value === 'object' && value !== null && Object.hasOwn(value, key)
      ? (value as Record<string | number, unknown>)[key]
      : undefined;
    if ((node.kind === 'object' || node.kind === 'union') && node.unit !== undefined) {
      units.push({ kind: node.unit, path: path.slice(0, i + 1) });
    }
  }
  return { node, units };
};

export const isIRItemPath = (path: IRPath, _root?: unknown): boolean =>
  path.length === 4 && path[0] === 'choices' && typeof path[1] === 'number' && path[2] === 'items' && typeof path[3] === 'number';

export const isIRPartPath = (path: IRPath, root: unknown): boolean =>
  path.length === 6
  && path[0] === 'choices'
  && typeof path[1] === 'number'
  && path[2] === 'items'
  && typeof path[3] === 'number'
  && path[4] === 'content'
  && typeof path[5] === 'number'
  && (valueAt(root, path.slice(0, 4)) as { type?: unknown } | undefined)?.type === 'message';

export const irChoicePath = (choice: number): IRPath => ['choices', choice];
export const irItemPath = (choice: number, item: number): IRPath => ['choices', choice, 'items', item];
export const irPartPath = (choice: number, item: number, part: number): IRPath => ['choices', choice, 'items', item, 'content', part];

export const irEndedUnit = (event: IREvent): IRUnit | undefined => {
  if (event.type === 'choice_end') return { kind: 'choice', path: irChoicePath(event.choice) };
  if (event.type === 'item_end') return { kind: 'item', path: irItemPath(event.choice, event.item) };
  if (event.type === 'part_end') return { kind: 'part', path: irPartPath(event.choice, event.item, event.part) };
  return undefined;
};

export const irRecordOwnerPaths = (record: IRRecord, root: unknown): readonly IRPath[] => {
  if (record.type === 'write') return (resolveIRPath(record.path, root)?.units ?? []).map(unit => unit.path).reverse();
  const ended = irEndedUnit(record);
  return ended === undefined ? [] : [ended.path];
};
