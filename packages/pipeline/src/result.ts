import { carryResources, getCarriedResources, isResource } from '@floway-dev/pipeline-core';

export interface Ok<out T> {
  readonly ok: true;
  readonly value: T;
}

export interface Err<out E> {
  readonly ok: false;
  readonly error: E;
}

export type Result<T, E> = Ok<T> | Err<E>;

export const ok = <T>(value: T): Ok<T> => {
  const result: Ok<T> = { ok: true, value };
  if (isResource(value)) return carryResources(result, value);
  if (typeof value === 'object' && value !== null) {
    const carried = getCarriedResources(value);
    if (carried !== undefined) return carryResources(result, carried);
  }
  return result;
};

export const err = <E>(error: E): Err<E> => ({ ok: false, error });

export const isResult = (value: unknown): value is Result<unknown, unknown> => {
  if (typeof value !== 'object' || value === null || !('ok' in value)) return false;
  const candidate = value as { ok?: unknown };
  if (candidate.ok === true) return 'value' in value;
  if (candidate.ok === false) return 'error' in value;
  return false;
};
