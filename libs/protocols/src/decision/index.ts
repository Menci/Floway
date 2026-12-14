// Decision endpoints speak one of two wire dialects. `typesafe-systemone`
// carries `state` plus a map of typed questions; reachable servers are TypeSafe
// Jev's and Ollama's /v1/systemone, Copilot's microsoft-decision-1
// /v1/systemone, and Microsoft-Decision-1's /providers/microsoft/v1/systemone
// on Foundry. `openai-decisions` carries `input` plus an array of
// `predicate`/`choice`/`score` questions; Copilot serves it at
// gpt-6-luna-decisions' /v1/decisions. One model serves exactly one dialect:
// Copilot answers 400 `no_available_model_endpoints` when the model is called
// over the other one.
export const DECISION_PROTOCOLS = ['typesafe-systemone', 'openai-decisions'] as const;
export type DecisionProtocol = typeof DECISION_PROTOCOLS[number];

export { DEFAULT_DECISION_PATHS } from './default-paths.ts';
