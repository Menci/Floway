const REDACTED = '[REDACTED]';
const INSPECT_CUSTOM = Symbol.for('nodejs.util.inspect.custom');

declare const SECRET_BRAND: unique symbol;

// Explicit type-level secret marker. Wrap credentials with `secret(...)` at
// minting sites and redact strictly via `isSecret` so exact-fidelity proxying
// preserves arbitrary caller headers and fields untouched. Co-located with
// `HttpHeaders` and `redactLogSink` in `@floway-dev/pipeline`.
export interface Secret<out T> {
  readonly [SECRET_BRAND]: () => T;
  toString(): string;
  toJSON(): string;
  [Symbol.toPrimitive](): string;
}

class SecretHandle<out T> implements Secret<T> {
  declare readonly [SECRET_BRAND]: () => T;

  constructor() {
    Object.freeze(this);
  }

  toString(): string {
    return REDACTED;
  }

  toJSON(): string {
    return REDACTED;
  }

  [Symbol.toPrimitive](): string {
    return REDACTED;
  }

  [INSPECT_CUSTOM](): string {
    return REDACTED;
  }
}

const secretValues = new WeakMap<object, unknown>();

export const secret = <T>(value: T): Secret<T> => {
  const handle = new SecretHandle<T>();
  secretValues.set(handle, value);
  return handle;
};

export const isSecret = (value: unknown): value is Secret<unknown> =>
  typeof value === 'object' && value !== null && secretValues.has(value);

export function unwrapSecret<T>(value: Secret<T>): T;
export function unwrapSecret<T>(value: T | Secret<T>): T;
export function unwrapSecret(value: unknown): unknown {
  return typeof value === 'object' && value !== null && secretValues.has(value)
    ? secretValues.get(value)
    : value;
}
