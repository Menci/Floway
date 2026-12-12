// Row-hydration helpers for the `upstreams` table. Centralised so a
// poisoned upstream row surfaces the same diagnostic on every read path —
// error attribution and validation policy stay uniform across SELECT
// shapes.

import { assertUpstreamKind, type UpstreamKind } from '@floway-dev/upstream';

// The operator-chosen badge hue, as an OKLCH hue angle in degrees. It is the
// only dimension of the badge an operator picks: the dashboard fixes lightness
// and chroma, washes the hue to 10% for the fill and 35% for the outline, and
// solves the label against that fill for a contrast floor, so nothing else in
// the color would survive being chosen.
export const UPSTREAM_HUE_DEGREES = 360;

// Parse a wire / persisted upstream hue. Integers in `[0, 360)` pass through;
// everything else throws, including a float, a wrappable angle, and a missing
// value. Callers that want row-attributed error messages wrap this in a
// try/catch and re-throw, mirroring the normalize*/parse* split used by every
// other row hydrator in `packages/gateway/src/repo/sql.ts`.
export const normalizeUpstreamHue = (value: unknown): number => {
  if (typeof value !== 'number') throw new Error(`upstreamHue must be a number, got ${typeof value}`);
  if (!Number.isInteger(value) || value < 0 || value >= UPSTREAM_HUE_DEGREES) {
    throw new Error(`upstreamHue must be an integer in [0, ${UPSTREAM_HUE_DEGREES}), got ${value}`);
  }
  return value;
};

export const parseUpstreamKind = (id: string, value: string | null): UpstreamKind => {
  try {
    return assertUpstreamKind(value ?? '');
  } catch (cause) {
    throw new Error(`Invalid upstream kind for ${id}`, { cause });
  }
};

export const parseUpstreamHue = (id: string, value: unknown): number => {
  try {
    return normalizeUpstreamHue(value);
  } catch (cause) {
    throw new Error(`Invalid upstream hue for ${id}`, { cause });
  }
};
