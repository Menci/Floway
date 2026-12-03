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
  readonly debug: (message: string, fields?: Readonly<Record<string, unknown>>) => void;
  readonly info: (message: string, fields?: Readonly<Record<string, unknown>>) => void;
  readonly warn: (message: string, fields?: Readonly<Record<string, unknown>>) => void;
  readonly error: (message: string, error?: unknown, fields?: Readonly<Record<string, unknown>>) => void;
  readonly child: (fields: Readonly<Record<string, unknown>>) => Logger;
}

const REDACTED = '[REDACTED]';

const sanitizeValue = (value: unknown, active: Set<object>): unknown => {
  if (isSecret(value)) return REDACTED;
  if (value === null || typeof value !== 'object') return value;
  if (value instanceof Error || value instanceof Date || value instanceof RegExp || ArrayBuffer.isView(value)) {
    return value;
  }
  if (active.has(value)) return '[Circular]';
  active.add(value);
  try {
    if (Array.isArray(value)) {
      return value.map(item => sanitizeValue(item, active));
    }
    const proto = Object.getPrototypeOf(value);
    if (proto !== Object.prototype && proto !== null) return value;
    const out: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value)) {
      out[key] = sanitizeValue(entry, active);
    }
    return out;
  } finally {
    active.delete(value);
  }
};

const sanitizeFields = (
  base: Readonly<Record<string, unknown>> | undefined,
  extra: Readonly<Record<string, unknown>> | undefined,
): Readonly<Record<string, unknown>> | undefined => {
  if (base === undefined && extra === undefined) return undefined;
  const merged = base === undefined ? { ...extra } : extra === undefined ? { ...base } : { ...base, ...extra };
  if (Object.keys(merged).length === 0) return undefined;
  const active = new Set<object>();
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(merged)) {
    out[key] = sanitizeValue(value, active);
  }
  return out;
};

export const defaultLogSink: LogSink = entry => {
  const method = entry.level === 'error'
    ? console.error
    : entry.level === 'warn'
      ? console.warn
      : entry.level === 'info'
        ? console.info
        : console.debug;

  if (entry.error !== undefined && entry.fields !== undefined) {
    method(entry.message, entry.error, entry.fields);
  } else if (entry.error !== undefined) {
    method(entry.message, entry.error);
  } else if (entry.fields !== undefined) {
    method(entry.message, entry.fields);
  } else {
    method(entry.message);
  }
};

export const createLogger = (sink: LogSink, baseFields?: Readonly<Record<string, unknown>>): Logger => {
  const emit = (level: LogLevel, message: string, fields?: Readonly<Record<string, unknown>>, error?: unknown): void => {
    const resolvedFields = sanitizeFields(baseFields, fields);
    const entry: LogEntry = {
      level,
      message,
      ...(resolvedFields !== undefined ? { fields: resolvedFields } : {}),
      ...(error !== undefined ? { error } : {}),
    };
    sink(entry);
  };

  return {
    debug: (message, fields) => emit('debug', message, fields),
    info: (message, fields) => emit('info', message, fields),
    warn: (message, fields) => emit('warn', message, fields),
    error: (message, error, fields) => emit(
      'error',
      message,
      fields,
      error !== undefined ? (isSecret(error) ? REDACTED : error) : undefined,
    ),
    child: fields => createLogger(sink, sanitizeFields(baseFields, fields)),
  };
};
