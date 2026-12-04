const REDACTED = '[REDACTED]';
const INSPECT_CUSTOM = Symbol.for('nodejs.util.inspect.custom');

export class Secret<out T> {
  readonly #value: T;

  constructor(value: T) {
    this.#value = value;
    Object.freeze(this);
  }

  map<U>(fn: (value: T) => U): Secret<U> {
    return new Secret(fn(this.#value));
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

  static isSecret(value: unknown): value is Secret<unknown> {
    return typeof value === 'object' && value !== null && #value in value;
  }

  static unwrap<T>(value: Secret<T>): T {
    return value.#value;
  }
}

export const secret = <T>(value: T): Secret<T> => new Secret(value);

export const isSecret = (value: unknown): value is Secret<unknown> => Secret.isSecret(value);

export function unwrapSecret<T>(value: Secret<T>): T;
export function unwrapSecret<T>(value: T | Secret<T>): T;
export function unwrapSecret<T>(value: T | Secret<T>): T {
  return Secret.isSecret(value) ? Secret.unwrap(value as Secret<T>) : value;
}
