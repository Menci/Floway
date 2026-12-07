import { isSecret } from './secret.ts';
import type { LogEntry, Logger, LogLevel, LogSink } from '@floway-dev/pipeline-core';

export type { LogEntry, Logger, LogLevel, LogSink };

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
