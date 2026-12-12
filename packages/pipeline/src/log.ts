import { isSecret } from './secret.ts';

export type LogLevel = 'debug' | 'info' | 'warn' | 'error';

export interface LogEntry {
  readonly level: LogLevel;
  readonly stage: string;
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
}

const REDACTED = '[REDACTED]';

const sanitizeValue = (value: unknown, active: Set<object>): unknown => {
  if (isSecret(value)) return REDACTED;
  if (value === null || typeof value !== 'object') return value;
  const isArray = Array.isArray(value);
  if (!isArray) {
    const proto = Object.getPrototypeOf(value);
    if (proto !== Object.prototype && proto !== null) return value;
  }
  if (active.has(value)) return '[Circular]';
  active.add(value);
  try {
    if (isArray) return value.map(item => sanitizeValue(item, active));
    const out: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value)) out[key] = sanitizeValue(entry, active);
    return out;
  } finally {
    active.delete(value);
  }
};

const sanitizeFields = (fields: Readonly<Record<string, unknown>>): Readonly<Record<string, unknown>> => {
  const keys = Object.keys(fields);
  if (keys.length === 0) return fields;
  const active = new Set<object>();
  const out: Record<string, unknown> = {};
  for (const key of keys) out[key] = sanitizeValue(fields[key], active);
  return out;
};

export const redactLogSink = (sink: LogSink): LogSink => entry => {
  const redactedFields = entry.fields === undefined ? undefined : sanitizeFields(entry.fields);
  const redactedError = entry.error !== undefined && isSecret(entry.error) ? REDACTED : entry.error;
  sink({
    level: entry.level,
    stage: entry.stage,
    message: entry.message,
    ...(redactedFields === undefined ? {} : { fields: redactedFields }),
    ...(redactedError === undefined ? {} : { error: redactedError }),
  });
};

export const defaultLogSink: LogSink = entry => {
  const method = entry.level === 'error'
    ? console.error
    : entry.level === 'warn'
      ? console.warn
      : entry.level === 'info' ? console.info : console.debug;
  const args: unknown[] = [entry.message];
  if (entry.error !== undefined) args.push(entry.error);
  args.push(entry.fields === undefined ? { stage: entry.stage } : { stage: entry.stage, ...entry.fields });
  method(...args);
};

export const createStageLogger = (stage: string, onLog: LogSink): Logger => {
  const logger: Logger = {
    debug: (message, fields) => {
      onLog(fields === undefined ? { level: 'debug', stage, message } : { level: 'debug', stage, message, fields });
    },
    info: (message, fields) => {
      onLog(fields === undefined ? { level: 'info', stage, message } : { level: 'info', stage, message, fields });
    },
    warn: (message, fields) => {
      onLog(fields === undefined ? { level: 'warn', stage, message } : { level: 'warn', stage, message, fields });
    },
    error: (message, error, fields) => {
      onLog({
        level: 'error',
        stage,
        message,
        ...(error === undefined ? {} : { error }),
        ...(fields === undefined ? {} : { fields }),
      });
    },
  };
  return Object.freeze(logger);
};
