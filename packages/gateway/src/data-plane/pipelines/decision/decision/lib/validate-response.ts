import type { DecisionProtocol } from '@floway-dev/protocols/common';
import {
  decodeDecisionResponse,
  type CanonicalDecisionResponse,
} from '@floway-dev/protocols/decision';

export type CrossDialectDecisionValidation =
  | { readonly ok: true; readonly value: CanonicalDecisionResponse }
  | { readonly ok: false; readonly message: string };

export const validateCrossDialectDecisionBody = (
  targetProtocol: DecisionProtocol,
  parsedBody: unknown,
  sourceProtocol: DecisionProtocol,
): CrossDialectDecisionValidation => {
  const decoded = decodeDecisionResponse(targetProtocol, parsedBody);
  if (!decoded.ok) {
    return { ok: false, message: decoded.error.message };
  }

  if (sourceProtocol === 'typesafe-systemone') {
    const refusal = decoded.value.answers.find(answer => answer.type === 'refusal');
    if (refusal !== undefined) {
      return {
        ok: false,
        message: `answers.${refusal.name} is a refusal, which System One cannot express`,
      };
    }
  }

  return { ok: true, value: decoded.value };
};
