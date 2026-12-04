const CLEAN = 0;
const HAS_OPAQUE = 1;
const HAS_CYCLE = 2;
const HAS_MUTABLE_COLLECTION = 4;

interface FreezeFrame {
  readonly node: object;
  readonly children: unknown[];
  readonly freezeSelf: boolean;
  index: number;
  flags: number;
}

const isObj = (v: unknown): v is object => v !== null && typeof v === 'object';

export const createDeepFreezer = (
  isOpaque?: (node: object) => boolean,
): ((value: unknown, onOpaque?: (node: object) => void) => void) => {
  const frozenClean = new WeakSet<object>();

  return (value, onOpaque) => {
    const active = new Set<object>();
    const visited = new Map<object, number>();

    const finishLeaf = (node: object, flags: number, freezeSelf: boolean): number => {
      if (freezeSelf && !Object.isFrozen(node)) Object.freeze(node);
      visited.set(node, flags);
      if (flags === CLEAN) frozenClean.add(node);
      return flags;
    };

    const enter = (node: unknown): number | FreezeFrame => {
      if (!isObj(node)) return CLEAN;
      if (isOpaque?.(node) === true) {
        onOpaque?.(node);
        return HAS_OPAQUE;
      }
      if (frozenClean.has(node)) return CLEAN;
      if (active.has(node)) return HAS_CYCLE;
      const previous = visited.get(node);
      if (previous !== undefined) return previous;

      if (ArrayBuffer.isView(node)) {
        // Nonempty typed arrays throw TypeError on Object.freeze and hold only scalar elements.
        return finishLeaf(node, CLEAN, node.byteLength === 0);
      }

      let flags = CLEAN;
      const children: unknown[] = [];

      // Object.freeze does not block Map.prototype.set or Set.prototype.add, so
      // never cache collections or any ancestor containing them in frozenClean.
      if (node instanceof Map) {
        flags |= HAS_MUTABLE_COLLECTION;
        for (const [k, v] of node.entries()) {
          if (isObj(k)) children.push(k);
          if (isObj(v)) children.push(v);
        }
      } else if (node instanceof Set) {
        flags |= HAS_MUTABLE_COLLECTION;
        for (const v of node.values()) {
          if (isObj(v)) children.push(v);
        }
      }

      for (const key of Reflect.ownKeys(node)) {
        const descriptor = Object.getOwnPropertyDescriptor(node, key);
        if (descriptor === undefined) continue;
        if ('value' in descriptor) {
          if (isObj(descriptor.value)) children.push(descriptor.value);
        } else {
          flags |= HAS_MUTABLE_COLLECTION;
        }
      }

      if (children.length === 0) return finishLeaf(node, flags, true);
      active.add(node);
      return { node, children, freezeSelf: true, index: 0, flags };
    };

    const root = enter(value);
    if (typeof root === 'number') return;

    const stack: FreezeFrame[] = [root];
    while (stack.length > 0) {
      const frame = stack[stack.length - 1]!;
      if (frame.index < frame.children.length) {
        const next = enter(frame.children[frame.index++]!);
        if (typeof next === 'number') frame.flags |= next;
        else stack.push(next);
        continue;
      }
      active.delete(frame.node);
      finishLeaf(frame.node, frame.flags, frame.freezeSelf);
      stack.pop();
      if (stack.length > 0) stack[stack.length - 1]!.flags |= frame.flags;
    }
  };
};
