// `Result<T, E>` is deliberately pure and uncoupled from `Resource` custody:
// expected failures and caller aborts travel as plain `Result` values while
// `throw` is reserved for panics. Do not couple `ok()` to `carryResources` —
// hot-path `yield ok(chunk)` stays WeakMap-free, and stage boundaries that wrap
// a `Resource` inside `Result` attach `carryResources(ok(r), r)` explicitly
// (enforced by assertions-mode verification).
export interface Ok<out T> {
  readonly ok: true;
  readonly value: T;
}

export interface Err<out E> {
  readonly ok: false;
  readonly error: E;
}

export type Result<T, E> = Ok<T> | Err<E>;

export const ok = <T>(value: T): Ok<T> => ({ ok: true, value });

export const err = <E>(error: E): Err<E> => ({ ok: false, error });

export const isResult = (value: unknown): value is Result<unknown, unknown> => {
  if (typeof value !== 'object' || value === null || !('ok' in value)) return false;
  const candidate = value as { ok?: unknown };
  if (candidate.ok === true) return 'value' in value;
  if (candidate.ok === false) return 'error' in value;
  return false;
};
