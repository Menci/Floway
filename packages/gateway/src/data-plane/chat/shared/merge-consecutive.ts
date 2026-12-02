export const mergeConsecutive = <T>(
  items: readonly T[],
  merge: (prev: T, next: T) => T | undefined,
): T[] =>
  items.reduce<T[]>((acc, item) => {
    const prev = acc.at(-1);
    const combined = prev === undefined ? undefined : merge(prev, item);
    if (combined !== undefined) acc[acc.length - 1] = combined;
    else acc.push(item);
    return acc;
  }, []);

export const mergeStringOrParts = <TPart>(
  prev: string | TPart[],
  next: string | TPart[],
  toTextPart: (text: string) => TPart,
): string | TPart[] => {
  if (typeof prev === 'string' && typeof next === 'string') {
    if (prev.length === 0) return next;
    if (next.length === 0) return prev;
    return `${prev}\n\n${next}`;
  }
  const prevParts = typeof prev === 'string' ? (prev.length > 0 ? [toTextPart(prev)] : []) : prev;
  const nextParts = typeof next === 'string' ? (next.length > 0 ? [toTextPart(next)] : []) : next;
  return [...prevParts, ...nextParts];
};
