import { useEffect, useState } from 'react';

import type { ApiResult } from '../../api/client';
import { getCodexModelsPreview } from '../../api/client-settings';

export type CodexModelsPreviewState =
  | { readonly status: 'loading' }
  | { readonly status: 'ready'; readonly slugs: readonly string[] }
  | { readonly status: 'error'; readonly message: string };

export const previewStateFromApiResult = (
  result: ApiResult<{ slugs: string[] }>,
): CodexModelsPreviewState =>
  result.error
    ? { status: 'error', message: result.error.message }
    : { status: 'ready', slugs: result.data.slugs };

// Fetches the Codex catalog preview scoped to an API key's selected upstreams.
// When no upstream override is active, reuses the preloaded unrestricted catalog
// without issuing an extra network request.
export const useScopedCodexModelsPreview = (
  base: CodexModelsPreviewState | undefined,
  upstreamOverride: boolean,
  upstreamIds: readonly string[],
): CodexModelsPreviewState | undefined => {
  const upstreamKey = upstreamOverride ? upstreamIds.join('\0') : null;
  const [scopedResult, setScopedResult] = useState<{
    readonly key: string;
    readonly state: CodexModelsPreviewState;
  } | null>(null);

  useEffect(() => {
    if (base === undefined || upstreamKey === null || upstreamIds.length === 0) return;
    const controller = new AbortController();
    void getCodexModelsPreview({
      scoped: true,
      upstreamIds,
      signal: controller.signal,
    }).then(result => {
      if (controller.signal.aborted) return;
      setScopedResult({ key: upstreamKey, state: previewStateFromApiResult(result) });
    });
    return () => controller.abort();
  }, [base, upstreamKey, upstreamIds]);

  if (base === undefined) return undefined;
  if (upstreamKey === null) return base;
  if (upstreamIds.length === 0) return { status: 'ready', slugs: [] };
  return scopedResult?.key === upstreamKey ? scopedResult.state : { status: 'loading' };
};
