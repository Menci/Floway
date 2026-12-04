// Field-fidelity primitive shared by every reassembler that turns an upstream
// SSE stream into a single non-streaming result. Reassemblers reach for typed
// accumulators on the fields they understand (string concat, array merge by
// index, etc.); this helper covers everything else, so a future upstream
// extension survives without a code change.
//
// The accumulation rules are deliberately simple:
//
// - String + string: concatenate. Streaming text fields a future upstream
//   adds (a sibling of `content` / `reasoning_text` etc.) accumulate
//   automatically.
// - Array of objects: entries carrying a non-negative safe-integer `index`
//   merge densely by matching `index` (ordered ascending, recursing into
//   string fields and shallow-merging plain objects without allocating sparse
//   array holes); other entries append in arrival order. Mirrors `tool_calls`'
//   streaming wire shape so an unknown vendor extension that copies it survives.
// - Plain object + plain object: shallow merge. Last write wins per key.
// - Anything else: last non-null value wins.
//
// Caller contract: the string-concat default assumes any unknown string field
// is a streaming text delta. Stable scalar string fields — the kind an
// upstream repeats unchanged on every chunk (e.g. OpenAI's
// `system_fingerprint`, `service_tier`) — MUST be registered as known keys
// by the caller, otherwise this helper concatenates the same value N times.

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

const isPlainObjectArray = (value: unknown): value is Record<string, unknown>[] => {
  if (!Array.isArray(value)) return false;
  for (const item of value) {
    if (!isPlainObject(item)) return false;
  }
  return true;
};

const isArrayItemIndex = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;

const setOwnProperty = (target: Record<string, unknown>, key: string, value: unknown): void => {
  if (key === '__proto__') Object.defineProperty(target, key, { value, enumerable: true, writable: true, configurable: true });
  else target[key] = value;
};

const mergeObjectEntry = (target: Record<string, unknown>, incoming: Record<string, unknown>): void => {
  for (const [k, v] of Object.entries(incoming)) {
    if (k === 'index') continue;
    const current = Object.hasOwn(target, k) ? target[k] : undefined;
    if (typeof current === 'string' && typeof v === 'string') setOwnProperty(target, k, current + v);
    else if (isPlainObject(current) && isPlainObject(v)) setOwnProperty(target, k, { ...current, ...v });
    else if (v !== undefined && v !== null) setOwnProperty(target, k, v);
  }
};

const mergeObjectArrays = (
  existing: readonly Record<string, unknown>[],
  incoming: readonly Record<string, unknown>[],
): Record<string, unknown>[] => {
  const indexed = new Map<number, Record<string, unknown>>();
  const unindexed: Record<string, unknown>[] = [];

  const insert = (item: Record<string, unknown>): void => {
    const rawIndex = Object.hasOwn(item, 'index') ? item.index : undefined;
    if (!isArrayItemIndex(rawIndex)) {
      unindexed.push({ ...item });
      return;
    }
    const current = indexed.get(rawIndex);
    if (current !== undefined) mergeObjectEntry(current, item);
    else indexed.set(rawIndex, { ...item });
  };

  for (const item of existing) insert(item);
  for (const item of incoming) insert(item);

  const sortedIndexed = [...indexed.entries()]
    .toSorted(([left], [right]) => left - right)
    .map(([, item]) => item);
  return unindexed.length === 0 ? sortedIndexed : [...sortedIndexed, ...unindexed];
};

const accumulate = (acc: Record<string, unknown>, key: string, value: unknown): void => {
  if (value === undefined || value === null) return;
  const existing = Object.hasOwn(acc, key) ? acc[key] : undefined;

  if (typeof existing === 'string' && typeof value === 'string') {
    setOwnProperty(acc, key, existing + value);
    return;
  }

  if (isPlainObjectArray(existing) && isPlainObjectArray(value)) {
    if (value.length === 0) return;
    setOwnProperty(acc, key, mergeObjectArrays(existing, value));
    return;
  }

  if (isPlainObject(existing) && isPlainObject(value)) {
    setOwnProperty(acc, key, { ...existing, ...value });
    return;
  }

  setOwnProperty(acc, key, value);
};

export const captureExtras = (source: Record<string, unknown>, knownKeys: ReadonlySet<string>, into: Record<string, unknown>): void => {
  for (const [key, value] of Object.entries(source)) {
    if (knownKeys.has(key)) continue;
    accumulate(into, key, value);
  }
};
