import { describe, expect, it, vi } from 'vitest';

import type { ApiKey } from '../../../src/api/types';
import { refreshRequestKeys } from '../../../src/components/requests/key-refresh';

const key = (id: string): ApiKey => ({
  id,
  name: id,
  key: id,
  enabled: true,
  created_at: '',
  last_used_at: null,
  upstream_ids: null,
  dump_retention_seconds: 3600,
  client_settings: {},
});

describe('request key refresh', () => {
  it('cannot redirect after its loader generation is aborted', async () => {
    const controller = new AbortController();
    let resolve!: (value: { data: ApiKey[] }) => void;
    const response = new Promise<{ data: ApiKey[] }>(done => { resolve = done; });
    const onNavigate = vi.fn();
    const onUpdate = vi.fn();
    const refresh = refreshRequestKeys({
      currentKeys: [key('key-a')],
      load: () => response,
      onNavigate,
      onUpdate,
      selectedKeyId: 'key-a',
      signal: controller.signal,
    });

    controller.abort();
    resolve({ data: [key('key-b')] });
    await refresh;

    expect(onNavigate).not.toHaveBeenCalled();
    expect(onUpdate).not.toHaveBeenCalled();
  });

  it('sorts dump-enabled keys by name and navigates to the first alphabetical key when the selection disappears', async () => {
    const onNavigate = vi.fn();
    const onUpdate = vi.fn();
    const named = (id: string, name: string): ApiKey => ({ ...key(id), name });

    await refreshRequestKeys({
      currentKeys: [named('key-z', 'Zulu')],
      load: async () => ({
        data: [
          named('id-1', 'Zulu'),
          named('id-2', 'key-10'),
          named('id-3', 'alpha'),
          named('id-4', 'Key-2'),
        ],
      }),
      onNavigate,
      onUpdate,
      selectedKeyId: 'id-1',
      signal: new AbortController().signal,
    });
    expect(onUpdate).toHaveBeenCalledWith(
      expect.arrayContaining([]),
      null,
    );
    expect((onUpdate.mock.calls[0]![0] as ApiKey[]).map(item => item.name)).toEqual(['alpha', 'Key-2', 'key-10', 'Zulu']);
    expect(onNavigate).not.toHaveBeenCalled();

    await refreshRequestKeys({
      currentKeys: [named('gone', 'Gone')],
      load: async () => ({
        data: [
          named('id-1', 'Zulu'),
          named('id-3', 'alpha'),
        ],
      }),
      onNavigate,
      onUpdate,
      selectedKeyId: 'gone',
      signal: new AbortController().signal,
    });
    expect(onNavigate).toHaveBeenCalledWith('id-3');
  });
});
