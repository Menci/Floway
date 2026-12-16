// Decision endpoints speak one of three wire dialects. `typesafe-systemone`
// carries `state` plus a map of typed questions; reachable servers are TypeSafe
// Jev's and Ollama's /v1/systemone, Copilot's microsoft-decision-1
// /v1/systemone, and Microsoft-Decision-1's /providers/microsoft/v1/systemone
// on Foundry. `openai-decisions` carries `input` plus an array of
// `predicate`/`choice`/`score` questions; Copilot serves it at
// gpt-6-luna-decisions' /v1/decisions. `gemini-decisions` carries `input` plus
// a map of `noul`/`choice`/`score` questions; the Gemini Developer API serves
// it at /v1beta/decisions and Vertex AI at its location's /decisions. One model
// serves exactly one dialect: Copilot answers 400
// `no_available_model_endpoints` when the model is called over a different one.
export const DECISION_PROTOCOLS = ['typesafe-systemone', 'openai-decisions', 'gemini-decisions'] as const;
export type DecisionProtocol = typeof DECISION_PROTOCOLS[number];

export const DEFAULT_DECISION_PATHS: Readonly<Record<DecisionProtocol, string>> = {
  // TypeSafe Jev HTTP contract, which every System One implementation copies.
  // https://docs.typesafe.ai/api
  'typesafe-systemone': '/v1/systemone',
  // OpenAI Decisions API. An Azure OpenAI deployment needs its own `path`
  // override: the Azure provider joins this to the resource host, but the
  // decisions endpoint lives under /openai/v1.
  // https://developers.openai.com/api/docs/guides/decisions
  'openai-decisions': '/v1/decisions',
  // Gemini Decisions on the Gemini Developer API, which serves it under /v1beta/.
  // https://aistudio.google.com/api-reference/decisions
  'gemini-decisions': '/v1beta/decisions',
};
