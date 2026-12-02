import type { RerankProtocol } from '@floway-dev/protocols/common';
import {
  decodeRerankResponse,
  type CanonicalRerankRequest,
  type CanonicalRerankResponse,
} from '@floway-dev/protocols/rerank';

export type CrossDialectRerankValidation =
  | { readonly ok: true; readonly value: CanonicalRerankResponse }
  | { readonly ok: false; readonly message: string };

export const validateCrossDialectRerankBody = (
  targetProtocol: RerankProtocol,
  parsedBody: unknown,
  request: CanonicalRerankRequest,
): CrossDialectRerankValidation => {
  const decoded = decodeRerankResponse(targetProtocol, parsedBody);
  if (!decoded.ok) {
    return { ok: false, message: decoded.error.message };
  }

  if (request.returnDocuments === true) {
    for (const item of decoded.value.results) {
      if (request.documents[item.index] === undefined) {
        return {
          ok: false,
          message: `Rerank response result index ${item.index} is outside the request documents array`,
        };
      }
    }
  }

  return { ok: true, value: decoded.value };
};
