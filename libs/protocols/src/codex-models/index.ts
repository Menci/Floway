// Codex /models presets are open strings. Two name local modes that Codex
// resolves before sending either Responses settings or configuration updates.
// https://github.com/openai/codex/blob/rust-v0.177.0/codex-rs/protocol/src/openai_models.rs#L79-L110
// https://github.com/openai/codex/blob/rust-v0.177.0/codex-rs/protocol/src/openai_models/reasoning_effort.rs#L9-L39
export interface CodexReasoningLevel {
  effort: string;
  description: string;
}

export const isCodexClientEffort = (effort: unknown): effort is 'ultra' | 'persistent' =>
  effort === 'ultra' || effort === 'persistent';

export const CODEX_PERSISTENT_WIRE_EFFORT = 'disabled';
