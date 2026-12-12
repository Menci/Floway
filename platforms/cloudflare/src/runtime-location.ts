// Cloudflare Workers scheduled handlers do not receive a Request, so
// `request.cf.colo` is absent. Querying `/cdn-cgi/trace` on a Cloudflare-hosted
// domain resolves the isolate's egress PoP; the resolved IATA code is constant
// for the isolate's lifetime and cached as a plain string without sharing
// in-flight I/O across invocations.
// https://developers.cloudflare.com/workers/runtime-apis/handlers/scheduled/
// https://developers.cloudflare.com/fundamentals/reference/cdn-cgi-endpoint/
const CLOUDFLARE_TRACE_URL = 'https://one.one.one.one/cdn-cgi/trace';
const TRACE_TIMEOUT_MS = 3_000;
const MAX_TRACE_BYTES = 4_096;

export const parseTraceColo = (traceText: string): string | null => {
  for (const rawLine of traceText.split(/\r?\n/)) {
    if (!rawLine.startsWith('colo=')) continue;
    const colo = rawLine.slice('colo='.length).trim().toUpperCase();
    return /^[A-Z0-9]+$/.test(colo) ? colo : null;
  }
  return null;
};

const readBoundedText = async (response: Response, maxBytes: number): Promise<string> => {
  if (response.body === null) return '';
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel();
        throw new Error(`Cloudflare trace response exceeded ${maxBytes} bytes`);
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder().decode(merged);
};

export const createScheduledRuntimeLocationResolver = (
  fetchTrace: (input: string, init: RequestInit) => Promise<Response> = (input, init) => fetch(input, init),
): (() => Promise<string | null>) => {
  let cachedColo: string | null = null;
  return async (): Promise<string | null> => {
    if (cachedColo !== null) return cachedColo;
    try {
      const response = await fetchTrace(CLOUDFLARE_TRACE_URL, {
        signal: AbortSignal.timeout(TRACE_TIMEOUT_MS),
      });
      if (!response.ok) {
        await response.body?.cancel();
        console.warn(`[scheduled] Cloudflare colo probe returned HTTP ${response.status}`);
        return null;
      }
      const colo = parseTraceColo(await readBoundedText(response, MAX_TRACE_BYTES));
      if (colo === null) {
        console.warn('[scheduled] Cloudflare colo probe response did not include a valid colo');
        return null;
      }
      cachedColo = colo;
      return colo;
    } catch (error) {
      console.warn('[scheduled] Cloudflare colo probe failed:', error);
      return null;
    }
  };
};

export const resolveScheduledRuntimeLocation = createScheduledRuntimeLocationResolver();
