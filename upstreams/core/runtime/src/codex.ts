// Structural Codex model metadata that an upstream runtime can expose for the
// gateway's Codex `/models` catalog synthesizer without coupling gateway
// data-plane to a specific upstream package.
// https://github.com/openai/codex/blob/6c0cee502d215e5df2dd9a303cf2e252229c9e12/codex-rs/models-manager/models.json
export interface CodexModelServiceTier {
  id: string;
  name: string;
  description: string;
}

export interface CodexModelSettings {
  tool_mode?: string | null;
  apply_patch_tool_type?: string | null;
  multi_agent_version?: string | null;
  multi_agent_reasoning_effort?: string | null;
  default_verbosity?: string | null;
  support_verbosity?: boolean;
  supports_search_tool?: boolean;
  supports_reasoning_effort_updates?: boolean;
  supports_reasoning_summary_parameter?: boolean;
  supports_reasoning_summaries?: boolean;
  experimental_supported_tools?: string[];
  service_tiers?: CodexModelServiceTier[];
}

export interface CodexModelMetadata extends CodexModelSettings {
  context_window: number;
  max_context_window?: number;
}
