import { afterEach, describe, expect, it, vi } from 'vitest';

import { createAttemptRetentionController } from '../src/attempt-retention.ts';

describe('createAttemptRetentionController', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('aborts attempt signal immediately on client disconnect while unarmed', () => {
    const onRetained = vi.fn();
    const client = new AbortController();
    const retention = createAttemptRetentionController({
      scopeSignal: client.signal,
      clientSignal: client.signal,
      drainTimeoutMs: 5_000,
      onRetained,
    });

    const reason = new Error('client closed before wire dial');
    client.abort(reason);

    expect(retention.retained).toBe(false);
    expect(retention.control.foregroundAborted).toBe(true);
    expect(retention.signal.aborted).toBe(true);
    expect(retention.signal.reason).toBe(reason);
    expect(onRetained).not.toHaveBeenCalled();

    retention.dispose();
  });

  it('retains attempt signal after arm(), invokes onRetained once, and aborts on drain timeout', () => {
    vi.useFakeTimers();
    const onRetained = vi.fn();
    const onTimeout = vi.fn();
    const client = new AbortController();
    const retention = createAttemptRetentionController({
      scopeSignal: client.signal,
      clientSignal: client.signal,
      drainTimeoutMs: 1_000,
      onRetained,
      onTimeout,
    });

    retention.control.arm();
    client.abort(new Error('client left mid-stream'));

    expect(retention.retained).toBe(true);
    expect(retention.control.foregroundAborted).toBe(true);
    expect(retention.signal.aborted).toBe(false);
    expect(onRetained).toHaveBeenCalledTimes(1);

    vi.advanceTimersByTime(999);
    expect(retention.signal.aborted).toBe(false);
    expect(onTimeout).not.toHaveBeenCalled();

    vi.advanceTimersByTime(1);
    expect(retention.signal.aborted).toBe(true);
    expect(onTimeout).toHaveBeenCalledTimes(1);
    expect(onTimeout.mock.calls[0]?.[0]).toBeInstanceOf(Error);

    retention.dispose();
  });

  it('aborts attempt signal immediately when disarm() runs after foreground disconnect, and cancels pending drain timer', () => {
    vi.useFakeTimers();
    const onTimeout = vi.fn();
    const client = new AbortController();
    const retention = createAttemptRetentionController({
      scopeSignal: client.signal,
      clientSignal: client.signal,
      drainTimeoutMs: 1_000,
      onTimeout,
    });

    retention.control.arm();
    const reason = new Error('client left during 401');
    client.abort(reason);
    expect(retention.retained).toBe(true);
    expect(retention.signal.aborted).toBe(false);

    retention.control.disarm();
    expect(retention.signal.aborted).toBe(true);
    expect(retention.signal.reason).toBe(reason);

    vi.advanceTimersByTime(2_000);
    expect(onTimeout).not.toHaveBeenCalled();

    retention.dispose();
  });

  it('aborts attempt signal immediately on non-client scope cancellation even when armed', () => {
    const onRetained = vi.fn();
    const client = new AbortController();
    const scope = new AbortController();
    const retention = createAttemptRetentionController({
      scopeSignal: scope.signal,
      clientSignal: client.signal,
      drainTimeoutMs: 5_000,
      onRetained,
    });

    retention.control.arm();
    const reason = new Error('gateway panic teardown');
    scope.abort(reason);

    expect(retention.retained).toBe(false);
    expect(retention.control.foregroundAborted).toBe(false);
    expect(retention.signal.aborted).toBe(true);
    expect(retention.signal.reason).toBe(reason);
    expect(onRetained).not.toHaveBeenCalled();

    retention.dispose();
  });

  it('clears the drain timer on dispose() without firing onTimeout', () => {
    vi.useFakeTimers();
    const onTimeout = vi.fn();
    const client = new AbortController();
    const retention = createAttemptRetentionController({
      scopeSignal: client.signal,
      clientSignal: client.signal,
      drainTimeoutMs: 500,
      onTimeout,
    });

    retention.control.arm();
    client.abort(new Error('client left'));
    retention.dispose();

    vi.advanceTimersByTime(1_000);
    expect(retention.signal.aborted).toBe(false);
    expect(onTimeout).not.toHaveBeenCalled();
  });
});
