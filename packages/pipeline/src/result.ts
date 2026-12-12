// Pure value-level `Result<T, E>` uncoupled from `Resource` custody: expected
// failures and caller aborts travel as `Result` values while `throw` is
// reserved for panics. Keeping `ok()` allocation-only leaves hot-path
// `yield ok(chunk)` overhead minimal; stage boundaries returning a `Resource`
// inside `Result` attach it explicitly via `carryResources(ok(r), r)`, which
// assertions mode verifies.
export interface Ok<out T> {
  readonly ok: true;
  readonly value: T;
}

export interface Err<out E> {
  readonly ok: false;
  readonly error: E;
}

export type Result<T, E> = Ok<T> | ([E] extends [never] ? never : Err<E>);

export const ok = <T>(value: T): Ok<T> => ({ ok: true, value });

export const err = <E>(error: E): Err<E> => ({ ok: false, error });

export const isResult = (value: unknown): value is Result<unknown, unknown> => {
  if (typeof value !== 'object' || value === null || !('ok' in value)) return false;
  const candidate = value as { ok?: unknown };
  if (candidate.ok === true) return 'value' in value;
  if (candidate.ok === false) return 'error' in value;
  return false;
};
