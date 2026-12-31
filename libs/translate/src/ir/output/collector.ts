import { IRAbsent } from './absent.ts';
import { irEndedUnit, irPathKey, resolveIRPath, unionVariantNode, valueAt, type IRUnit } from './operation-paths.ts';
import type { IREvent, IRWrite, IRPath } from './records.ts';
import type { IRSchemaNode } from './schema.ts';
import { type IROutput } from './types.ts';
import { isJsonObject, isRawNumber } from '@floway-dev/json-shared';

const assertPlainValue = (path: IRPath, value: unknown): void => {
  if (value === undefined) throw new TypeError(`output IR values cannot contain undefined: ${irPathKey(path)}`);
  if (value === IRAbsent) throw new TypeError(`IRAbsent is not allowed at ${irPathKey(path)}`);
  if (typeof value !== 'object' || value === null || isRawNumber(value)) return;
  for (const [key, child] of Object.entries(value)) assertPlainValue([...path, Array.isArray(value) ? Number(key) : key], child);
};

const validateValue = (
  path: IRPath,
  node: IRSchemaNode,
  value: unknown,
  kind: 'initialize' | 'assign',
): void => {
  if (value === undefined) throw new TypeError(`output IR values cannot contain undefined: ${irPathKey(path)}`);
  if (node.kind === 'nullable') {
    if (value === null) return;
    node = node.of;
  }
  if (node.kind === 'string' && node.append === true) {
    if (kind === 'assign') throw new TypeError(`output IR append target cannot be assigned: ${irPathKey(path)}`);
    if (value !== '') throw new TypeError(`output IR append target must initialize to an empty string: ${irPathKey(path)}`);
  }
  switch (node.kind) {
  case 'string':
    if (value === IRAbsent) {
      if (kind === 'assign') throw new TypeError('IRAbsent must be assigned directly to call_id');
      if (node.absent !== true) throw new TypeError(`IRAbsent is not allowed at ${irPathKey(path)}`);
    } else if (typeof value !== 'string') throw new TypeError(`output IR value must be a string: ${irPathKey(path)}`);
    return;
  case 'number':
    if (typeof value !== 'number') throw new TypeError(`output IR value must be a number: ${irPathKey(path)}`);
    return;
  case 'array':
    if (!Array.isArray(value)) throw new TypeError(`output IR value must be an array: ${irPathKey(path)}`);
    value.forEach((child, index) => validateValue([...path, index], node.of, child, kind));
    return;
  case 'object':
  case 'union': {
    if (!isJsonObject(value)) throw new TypeError(`output IR value must be an object: ${irPathKey(path)}`);
    const variant = unionVariantNode(node, value);
    if (variant?.kind !== 'object') throw new TypeError(`output IR value has an unknown variant: ${irPathKey(path)}`);
    for (const [key, child] of Object.entries(value)) {
      const field = node.kind === 'union' && key === node.discriminant
        ? { kind: 'string' } as const
        : Object.hasOwn(variant.fields, key) ? variant.fields[key] : undefined;
      if (field === undefined) throw new TypeError(`output IR value has no field ${key}: ${irPathKey(path)}`);
      validateValue([...path, key], field, child, kind);
    }
    return;
  }
  case 'opaque':
    assertPlainValue(path, value);
  }
};

const assertComplete = (path: IRPath, node: IRSchemaNode, value: unknown): void => {
  const actual = unionVariantNode(node, value);
  if (actual === undefined || typeof value !== 'object' || value === null) return;
  if (actual.kind === 'array') (value as unknown[]).forEach((child, index) => assertComplete([...path, index], actual.of, child));
  else if (actual.kind === 'object') {
    const present = value as Record<string, unknown>;
    if (actual.requiresAnyOf !== undefined && !actual.requiresAnyOf.some(key => present[key] !== undefined)) {
      throw new TypeError(`output IR value requires one of ${actual.requiresAnyOf.join(', ')}: ${irPathKey(path)}`);
    }
    for (const [key, field] of Object.entries(actual.fields)) {
      if (!Object.hasOwn(present, key)) {
        if (!actual.optional.includes(key)) throw new TypeError(`output IR value requires field ${key}: ${irPathKey(path)}`);
        continue;
      }
      assertComplete([...path, key], field, present[key]);
    }
  }
};

export const createIRCollector = () => {
  const state: IROutput = { choices: [] };
  // Containers created by this collector. Everything else is borrowed from a record and
  // is copied before its first write.
  const owned = new WeakSet<object>([state, state.choices]);
  const open = new Set<string>();
  const closed = new Set<string>();
  const openChildren = new Map<string, number>();

  const writableContainer = (path: IRPath): Record<string | number, unknown> => {
    let target: Record<string | number, unknown> = state;
    for (const segment of path) {
      const child = target[segment] as object;
      if (!owned.has(child)) {
        const copy = Array.isArray(child) ? [...child] : { ...child };
        owned.add(copy);
        Object.defineProperty(target, segment, { value: copy, writable: true, enumerable: true, configurable: true });
      }
      target = target[segment] as Record<string | number, unknown>;
    }
    return target;
  };

  const closeUnit = (units: readonly IRUnit[]): void => {
    const unit = units[units.length - 1];
    const key = irPathKey(unit.path);
    if (!open.delete(key)) throw new TypeError(`output IR ${unit.kind} is not open: ${key}`);
    if ((openChildren.get(key) ?? 0) !== 0) throw new TypeError(`output IR ${unit.kind} ended with an open unit inside it: ${key}`);
    closed.add(key);
    if (units.length > 1) {
      const parentKey = irPathKey(units[units.length - 2].path);
      const count = openChildren.get(parentKey);
      if (count === undefined) throw new TypeError(`output IR lifecycle counter underflow: ${parentKey}`);
      if (count === 1) openChildren.delete(parentKey);
      else openChildren.set(parentKey, count - 1);
    }
  };

  // Returns whether the write changed the state.
  const applyWrite = (write: IRWrite): boolean => {
    if (write.value === undefined) throw new TypeError('output IR writes cannot carry undefined');
    const { path } = write;
    const resolution = resolveIRPath(path, state);
    if (resolution !== undefined) {
      for (const unit of resolution.units) {
        if (closed.has(irPathKey(unit.path))) throw new TypeError(`output IR write targets a closed ${unit.kind}: ${irPathKey(path)}`);
      }
    }
    const key = path.at(-1);
    if (key === undefined) throw new TypeError('output IR writes require a property path');
    const parentPath = path.slice(0, -1);
    const parent = valueAt(state, parentPath);
    if (parent === undefined) throw new TypeError(`Missing output IR path: ${irPathKey(parentPath)}`);
    if (typeof parent !== 'object' || parent === null) throw new TypeError('output IR write parent must be an object or array');
    const present = Object.hasOwn(parent, key);
    if (write.kind === 'initialize' && present) throw new TypeError('output IR initialize requires an absent target');
    if (Array.isArray(parent)) {
      if (typeof key !== 'number' || !Number.isInteger(key) || key < 0 || key > parent.length) throw new TypeError('output IR array write requires a contiguous nonnegative index');
      if (!present && key !== parent.length) throw new TypeError('output IR array insertion must use the next index');
      if (write.kind === 'initialize' && key !== parent.length) throw new TypeError('output IR array initialization must use the next index');
    }
    const current = (parent as Record<string | number, unknown>)[key];
    const node = resolution?.node;

    if (write.kind === 'append') {
      if (node?.kind !== 'string' || node.append !== true) throw new TypeError(`output IR append requires an append-target path: ${irPathKey(path)}`);
      if (typeof current !== 'string') throw new TypeError('output IR append requires a string target');
      if (typeof write.value !== 'string') throw new TypeError('output IR append requires a string value');
      if (write.value === '') return false;
    } else {
      if (node === undefined) throw new TypeError(`output IR path is not part of the output IR schema: ${irPathKey(path)}`);
      if (write.kind === 'initialize') {
        validateValue(path, node, write.value, 'initialize');
      } else if (write.value === IRAbsent) {
        if (node.kind !== 'string' || node.absent !== true) throw new TypeError(`IRAbsent is not allowed at ${irPathKey(path)}`);
        if (present) throw new TypeError('IRAbsent may only be assigned to an absent target');
      } else {
        validateValue(path, node, write.value, 'assign');
        if (present && Object.is(current, write.value)) return false;
      }
    }

    const target = writableContainer(parentPath);
    if (write.kind === 'append') target[key] = (target[key] as string) + write.value;
    else Object.defineProperty(target, key, { value: write.value, writable: true, enumerable: true, configurable: true });
    if (write.kind === 'initialize' && resolution !== undefined) {
      const unit = resolution.units.at(-1);
      if (unit !== undefined && unit.path.length === path.length) {
        open.add(irPathKey(unit.path));
        if (resolution.units.length > 1) {
          const parentKey = irPathKey(resolution.units[resolution.units.length - 2].path);
          openChildren.set(parentKey, (openChildren.get(parentKey) ?? 0) + 1);
        }
      }
    }
    return true;
  };

  const applyEvent = (event: IREvent): void => {
    const ended = irEndedUnit(event);
    if (ended !== undefined) {
      const resolution = resolveIRPath(ended.path, state);
      if (resolution === undefined || valueAt(state, ended.path) === undefined) throw new TypeError(`output IR ${ended.kind} does not exist: ${irPathKey(ended.path)}`);
      closeUnit(resolution.units);
      assertComplete(ended.path, resolution.node, valueAt(state, ended.path));
    } else if (event.type === 'finish' && open.size !== 0) {
      throw new TypeError('output IR finish arrived with open units');
    }
  };

  const value = <T = unknown>(path: IRPath): T | undefined => valueAt(state, path) as T | undefined;
  // A tool call that closed without a call ID has none to wait for.
  const valueOrAbsent = <T>(path: IRPath): T | typeof IRAbsent | undefined => {
    const actual = value<T | typeof IRAbsent>(path);
    if (actual !== undefined) return actual;
    const resolution = resolveIRPath(path, state);
    const owner = resolution?.units.at(-1);
    return resolution?.node.kind === 'string' && resolution.node.absent === true && owner !== undefined && closed.has(irPathKey(owner.path)) ? IRAbsent : undefined;
  };
  return { state, applyWrite, applyEvent, value, isOpen: (path: IRPath): boolean => open.has(irPathKey(path)), valueOrAbsent };
};

export type IRCollector = ReturnType<typeof createIRCollector>;
