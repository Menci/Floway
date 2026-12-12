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

const noop = (): void => {};

const NOOP_LOGGER: Logger = Object.freeze({
  debug: noop,
  info: noop,
  warn: noop,
  error: noop,
});

export const createStageLogger = (stage: string, onLog: LogSink | undefined): Logger => {
  if (onLog === undefined) return NOOP_LOGGER;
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
