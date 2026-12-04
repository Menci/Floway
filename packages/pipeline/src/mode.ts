import { isSecret, unwrapSecret } from './secret.ts';

export const TEST_MODE: boolean = (
  globalThis as { process?: { env?: Record<string, string | undefined> } }
).process?.env?.VITEST === 'true';

const registeredHandles = new WeakSet<object>();

export const registerHandleObject = (handle: object): void => {
  registeredHandles.add(handle);
};

export const isPlainRecord = (value: unknown): value is Record<string, unknown> => {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
};

const frozenHandleFree = new WeakSet<object>();

const CLEAN = 0;
const HAS_HANDLE = 1;
const HAS_CYCLE = 2;

export const deepFreeze = (value: unknown, allowedHandles?: ReadonlySet<object>): void => {
  if (!TEST_MODE) return;

  const active = new Set<object>();
  const visited = new Map<object, number>();

  const visit = (node: unknown): number => {
    if (node === null || typeof node !== 'object') {
      return CLEAN;
    }

    if (registeredHandles.has(node)) {
      if (!allowedHandles?.has(node)) {
        throw new Error('Undeclared handle discovered inside fact value');
      }
      return HAS_HANDLE;
    }

    if (frozenHandleFree.has(node)) {
      return CLEAN;
    }

    if (active.has(node)) {
      return HAS_CYCLE;
    }

    const previous = visited.get(node);
    if (previous !== undefined) {
      return previous;
    }

    active.add(node);
    let flags = CLEAN;

    if (isSecret(node)) {
      flags |= visit(unwrapSecret(node));
    } else if (ArrayBuffer.isView(node)) {
      // Nonempty typed arrays throw TypeError on Object.freeze and hold only scalar elements.
      if (node.byteLength === 0 && !Object.isFrozen(node)) {
        Object.freeze(node);
      }
    } else {
      if (node instanceof Map) {
        for (const [key, entry] of node.entries()) {
          flags |= visit(key);
          flags |= visit(entry);
        }
      } else if (node instanceof Set) {
        for (const entry of node.values()) {
          flags |= visit(entry);
        }
      }

      for (const key of Reflect.ownKeys(node)) {
        const descriptor = Object.getOwnPropertyDescriptor(node, key);
        if (descriptor !== undefined && 'value' in descriptor) {
          flags |= visit(descriptor.value);
        }
      }

      if (!Object.isFrozen(node)) {
        Object.freeze(node);
      }
    }

    active.delete(node);
    visited.set(node, flags);

    if (flags === CLEAN) {
      frozenHandleFree.add(node);
    }

    return flags;
  };

  visit(value);
};
