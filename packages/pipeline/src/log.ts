import { isSecret } from './secret.ts';

export type LogLevel = 'debug' | 'info' | 'warn' | 'error';

export interface LogEntry {
  readonly level: LogLevel;
  readonly message: string;
  readonly fields?: Readonly<Record<string, unknown>>;
  readonly error?: unknown;
}

export type LogSink = (entry: LogEntry) => void;

export interface Logger {
  debug(message: string, fields?: Readonly<Record<string, unknown>>): void;
  info(message: string, fields?: Readonly<Record<string, unknown>>): void;
  warn(message: string, fields?: Readonly<Record<string, unknown>>): void;
  error(message: string, error?: unknown, fields?: Readonly<Record<string, unknown>>): void;
  child(fields: Readonly<Record<string, unknown>>): Logger;
}

export interface LoggedServices {
  readonly log: Logger;
}

const REDACTED = '[REDACTED]';

const sanitizeValue = (value: unknown, active: Set<object>): unknown => {
  if (isSecret(value)) return REDACTED;
  if (value === null || typeof value !== 'object') return value;
  if (value instanceof Error || value instanceof Date || value instanceof RegExp || ArrayBuffer.isView(value)) return value;
  if (active.has(value)) return '[Circular]';
  active.add(value);
  try {
    if (Array.isArray(value)) return value.map(item => sanitizeValue(item, active));
    const proto = Object.getPrototypeOf(value);
    if (proto !== Object.prototype && proto !== null) return value;
    const out: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value)) out[key] = sanitizeValue(entry, active);
    return out;
  } finally {
    active.delete(value);
  }
};

export const defaultLogSink: LogSink = entry => {
  const method = entry.level === 'error'
    ? console.error
    : entry.level === 'warn'
      ? console.warn
      : entry.level === 'info' ? console.info : console.debug;
  const args: unknown[] = [entry.message];
  if (entry.error !== undefined) args.push(entry.error);
  if (entry.fields !== undefined) args.push(entry.fields);
  method(...args);
};

class BoundLogger implements Logger {
  readonly #sink: LogSink;
  readonly #parent: BoundLogger | null;
  readonly #fields: Readonly<Record<string, unknown>> | undefined;

  constructor(sink: LogSink, parent: BoundLogger | null = null, fields?: Readonly<Record<string, unknown>>) {
    this.#sink = sink;
    this.#parent = parent;
    this.#fields = fields;
  }

  #collect(target: Record<string, unknown>): void {
    if (this.#parent !== null) this.#parent.#collect(target);
    if (this.#fields !== undefined) Object.assign(target, this.#fields);
  }

  #emit(level: LogLevel, message: string, fields?: Readonly<Record<string, unknown>>, error?: unknown): void {
    let resolvedFields: Readonly<Record<string, unknown>> | undefined;
    if (this.#parent !== null || this.#fields !== undefined || fields !== undefined) {
      const merged: Record<string, unknown> = {};
      this.#collect(merged);
      if (fields !== undefined) Object.assign(merged, fields);
      const keys = Object.keys(merged);
      if (keys.length > 0) {
        const active = new Set<object>();
        const out: Record<string, unknown> = {};
        for (const key of keys) out[key] = sanitizeValue(merged[key], active);
        resolvedFields = out;
      }
    }
    this.#sink({
      level,
      message,
      ...(resolvedFields !== undefined ? { fields: resolvedFields } : {}),
      ...(error !== undefined ? { error } : {}),
    });
  }

  debug(message: string, fields?: Readonly<Record<string, unknown>>): void { this.#emit('debug', message, fields); }
  info(message: string, fields?: Readonly<Record<string, unknown>>): void { this.#emit('info', message, fields); }
  warn(message: string, fields?: Readonly<Record<string, unknown>>): void { this.#emit('warn', message, fields); }
  error(message: string, error?: unknown, fields?: Readonly<Record<string, unknown>>): void {
    this.#emit('error', message, fields, error !== undefined && isSecret(error) ? REDACTED : error);
  }
  child(fields: Readonly<Record<string, unknown>>): Logger { return new BoundLogger(this.#sink, this, fields); }
}

export const createLogger = (sink: LogSink): Logger => new BoundLogger(sink);

// Lazily binds `{ stage: stageName }` onto `services.log` for a stage invocation
// without allocating a child logger when the stage never touches `services.log`.
export const withStageLogger = <S extends LoggedServices>(services: S, stageName: string): S => {
  let stageLog: Logger | null = null;
  return Object.create(services, {
    log: {
      enumerable: true,
      get: () => (stageLog ??= services.log.child({ stage: stageName })),
    },
  }) as S;
};
