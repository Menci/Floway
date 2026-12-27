import type { MaybeRaw, TextValue } from '@floway-dev/json-shared';

// Input Fit IR contains cross-protocol request semantics; authenticated native replay bypasses it.
// Coverage comments name the source protocols that can populate each type or field.
// All
export interface IRInputSettings {
  readonly stream: boolean; // All
  readonly temperature?: MaybeRaw<number> | null; // All
  readonly top_p?: MaybeRaw<number> | null; // All
  readonly top_k?: MaybeRaw<number>; // Messages, GenerateContent
  readonly stop?: readonly string[]; // ChatCompletions, Messages, GenerateContent
  readonly seed?: MaybeRaw<number>; // ChatCompletions, GenerateContent
  // The visible-output ceiling is distinct from a cap that includes reasoning.
  readonly max_visible_output_tokens?: MaybeRaw<number> | null; // ChatCompletions
  readonly max_output_tokens?: MaybeRaw<number> | null; // All
  readonly output_format?: IRInputOutputFormat; // All
  readonly metadata?: Readonly<Record<string, string>> | null; // ChatCompletions, Responses, Messages
  readonly store?: boolean | null; // ChatCompletions, Responses
  readonly service_tier?: string | null; // All
  readonly parallel_tool_calls?: boolean | null; // ChatCompletions, Responses, Messages
  // Effort and numeric budget are independent source controls.
  readonly reasoning_effort?: string; // All
  readonly reasoning_budget?: MaybeRaw<number>; // Messages, GenerateContent
  readonly reasoning_budget_dynamic?: boolean; // Messages, GenerateContent
  readonly reasoning_summary?: string; // Responses
  readonly verbosity?: string; // ChatCompletions, Responses
  readonly prompt_cache_key?: string | null; // ChatCompletions, Responses
  readonly prompt_cache_retention?: string | null; // ChatCompletions, Responses
  readonly prompt_cache_options?: IRInputPromptCacheOptions; // ChatCompletions, Responses
  readonly safety_identifier?: string | null; // ChatCompletions, Responses
  readonly user?: string; // ChatCompletions, Responses
  readonly logprobs?: boolean | null; // ChatCompletions, Responses
  readonly top_logprobs?: MaybeRaw<number> | null; // ChatCompletions, Responses
  readonly choice_count?: MaybeRaw<number>; // ChatCompletions, GenerateContent
  readonly presence_penalty?: MaybeRaw<number> | null; // ChatCompletions, Responses, GenerateContent
  readonly frequency_penalty?: MaybeRaw<number> | null; // ChatCompletions, Responses, GenerateContent
}

// ChatCompletions, Responses
export interface IRInputPromptCacheOptions {
  readonly mode?: string; // ChatCompletions, Responses
  readonly ttl?: string; // ChatCompletions, Responses
}

// All
export interface IRInputOutputFormat {
  readonly type: 'text' | 'json_object' | 'json_schema'; // All
  readonly name?: string; // All
  readonly description?: string; // ChatCompletions, Responses
  readonly schema?: Readonly<Record<string, unknown>>; // All
  readonly strict?: boolean | null; // ChatCompletions, Responses, Messages
}

// Turns stay separate so restored native assistant turns can be interleaved.
// All
export interface IRInputRequestHeader {
  readonly settings: IRInputSettings; // All
  // Absent and empty are the same thing: a request that declares no tool. Each
  // callable identity appears once; a source that allows redeclaration resolves it.
  readonly tools?: readonly IRInputTool[]; // All
  readonly tool_choice?: IRInputToolChoice; // All
}

// Hosted tools have no cross-protocol IR form.
// All
export type IRInputTool = IRInputFunctionTool | IRInputCustomTool;

// All
export interface IRInputFunctionTool extends IRInputToolSelector {
  readonly type: 'function'; // All
  readonly description?: string; // All
  readonly parameters?: Readonly<Record<string, unknown>>; // All
  readonly strict?: boolean; // ChatCompletions, Responses, Messages
}

// ChatCompletions, Responses
export interface IRInputCustomTool extends IRInputToolSelector {
  readonly type: 'custom'; // ChatCompletions, Responses
  readonly description?: string; // ChatCompletions, Responses
  readonly format?: IRInputCustomToolFormat; // ChatCompletions, Responses
}

// ChatCompletions, Responses
export type IRInputCustomToolFormat =
  | { readonly type: 'text' } // ChatCompletions, Responses
  | {
    readonly type: 'grammar'; // ChatCompletions, Responses
    readonly definition: string; // ChatCompletions, Responses
    readonly syntax: string; // ChatCompletions, Responses
  }
  | {
    readonly type: 'unrecognized'; // ChatCompletions, Responses
    readonly value: object; // ChatCompletions, Responses
  };

// `allowed_tools` restricts calls without changing the visible declarations.
// All
export type IRInputToolChoice =
  | 'auto'
  | 'none'
  | 'required'
  | IRInputToolSelector
  | {
    readonly type: 'allowed_tools'; // ChatCompletions, Responses, GenerateContent
    readonly mode: 'auto' | 'required'; // ChatCompletions, Responses, GenerateContent
    readonly tools: readonly IRInputToolSelector[]; // ChatCompletions, Responses, GenerateContent
  };

// All
export interface IRInputToolSelector {
  readonly type: 'function' | 'custom'; // All
  readonly name: string; // All
  readonly namespace?: string; // Responses
}

// All
export type IRInputTurn = IRInputClientTurn | IRInputAssistantTurn;

// All
export interface IRInputClientTurn {
  readonly kind: 'client'; // All
  readonly items: readonly IRInputClientItem[]; // All
}

// All
export interface IRInputAssistantTurn {
  readonly kind: 'assistant'; // All
  readonly items: readonly IRInputAssistantItem[]; // All
}

// Flat ordered items let each target reconstruct its own message grouping.
// All
export type IRInputClientItem = IRInputInstructionItem | IRInputClientMessageItem | IRInputToolResultItem;

// All
export type IRInputAssistantItem =
  | IRInputAssistantMessageItem
  | IRInputReasoningItem
  | IRInputFunctionCallItem
  | IRInputCustomToolCallItem;

// Messages, Responses, GenerateContent
export interface IRInputInstructionItem {
  readonly type: 'instruction'; // Messages, Responses, GenerateContent
  readonly content: readonly IRInputTextPart[]; // Messages, Responses, GenerateContent
}

// All
export type IRInputClientMessageItem =
  | {
    readonly type: 'message'; // All
    readonly role: 'user'; // All
    readonly content: readonly IRInputUserContentPart[]; // All
  }
  | {
    readonly type: 'message'; // ChatCompletions, Responses, Messages
    readonly role: 'system' | 'developer'; // ChatCompletions, Responses, Messages
    readonly content: readonly IRInputTextPart[]; // ChatCompletions, Responses, Messages
  };

// All
export interface IRInputAssistantMessageItem {
  readonly type: 'message'; // All
  readonly content: readonly IRInputAssistantContentPart[]; // All
}

// All
export type IRInputUserContentPart =
  | IRInputTextPart
  | IRInputImagePart
  | IRInputFilePart
  | IRInputDocumentPart
  | IRInputAudioPart;

// All
export type IRInputAssistantContentPart = IRInputTextPart | IRInputRefusalPart;

// All
export interface IRInputTextPart {
  readonly type: 'text'; // All
  readonly text: TextValue; // All
}

// ChatCompletions, Responses
export interface IRInputRefusalPart {
  readonly type: 'refusal'; // ChatCompletions, Responses
  readonly refusal: TextValue; // ChatCompletions, Responses
}

// All
export interface IRInputImagePart {
  readonly type: 'image'; // All
  readonly image: IRInputMedia; // All
  readonly detail?: string | null; // ChatCompletions, Responses
}

// ChatCompletions, Responses, GenerateContent
export interface IRInputFilePart {
  readonly type: 'file'; // ChatCompletions, Responses, GenerateContent
  readonly file: IRInputMedia; // ChatCompletions, Responses, GenerateContent
  readonly filename?: string | null; // ChatCompletions, Responses
}

// Messages
export interface IRInputDocumentPart {
  readonly type: 'document'; // Messages
  readonly document: IRInputDocument; // Messages
}

// Messages
export interface IRInputDocument {
  readonly source: IRInputDocumentSource; // Messages
  readonly title?: string | null; // Messages
  readonly context?: string | null; // Messages
  readonly citations?: { readonly enabled?: boolean } | null; // Messages
  readonly cache_control?: IRInputCacheControl | null; // Messages
}

// Messages
export interface IRInputCacheControl {
  readonly type: 'ephemeral'; // Messages
  readonly ttl?: '5m' | '1h' | (string & {}); // Messages
}

// Messages
export type IRInputDocumentSource =
  | {
    readonly source_kind: 'media'; // Messages
    readonly media: IRInputMedia; // Messages
  }
  | {
    readonly source_kind: 'text'; // Messages
    readonly media_type: 'text/plain' | (string & {}); // Messages
    readonly text: TextValue; // Messages
  }
  | {
    readonly source_kind: 'content'; // Messages
    readonly content: readonly IRInputDocumentContentPart[]; // Messages
  };

// Messages
export type IRInputDocumentContentPart = (
  | (IRInputTextPart & {
    readonly citations?: readonly object[] | null; // Messages
  })
  | (IRInputImagePart & {
    readonly transformations?: { readonly oversized_image?: 'downsize' | 'error' | (string & {}) } | null; // Messages
  })
) & {
  readonly cache_control?: IRInputCacheControl | null; // Messages
};

// ChatCompletions, GenerateContent
export interface IRInputAudioPart {
  readonly type: 'audio'; // ChatCompletions, GenerateContent
  readonly audio: IRInputAudio; // ChatCompletions, GenerateContent
}

// ChatCompletions, GenerateContent
export interface IRInputAudio {
  readonly media_type: string; // ChatCompletions, GenerateContent
  readonly data: TextValue; // ChatCompletions, GenerateContent
}

// All
export type IRInputMedia =
  | {
    readonly source_kind: 'url'; // ChatCompletions, Responses, Messages
    readonly url: TextValue; // ChatCompletions, Responses, Messages
    readonly media_type?: string; // Messages
  }
  | {
    readonly source_kind: 'data'; // ChatCompletions, Responses
    readonly data: TextValue; // ChatCompletions, Responses
  }
  | {
    readonly source_kind: 'base64'; // Messages, GenerateContent
    readonly media_type?: string; // Messages, GenerateContent
    readonly data: TextValue; // Messages, GenerateContent
  }
  | {
    readonly source_kind: 'file'; // ChatCompletions, Responses, Messages
    readonly file_id: string; // ChatCompletions, Responses, Messages
  };

// Opaque signed reasoning remains in authenticated sidecars.
// Messages, Responses, GenerateContent
export interface IRInputReasoningItem {
  readonly type: 'reasoning'; // Messages, Responses, GenerateContent
  readonly id?: string; // GenerateContent
  readonly summary?: readonly TextValue[]; // Messages, Responses, GenerateContent
  readonly content?: readonly TextValue[]; // Responses
}

// All
export interface IRInputFunctionCallItem extends Pick<IRInputToolSelector, 'name' | 'namespace'> {
  readonly type: 'function_call'; // All
  readonly call_id?: string; // All
  // Raw JSON preserves malformed input and distinguishes omission from null or {}.
  readonly arguments?: string; // All
}

// ChatCompletions, Responses
export interface IRInputCustomToolCallItem extends Pick<IRInputToolSelector, 'name' | 'namespace'> {
  readonly type: 'custom_tool_call'; // ChatCompletions, Responses
  readonly call_id?: string; // ChatCompletions, Responses
  readonly input: TextValue; // ChatCompletions, Responses
}

// All
export interface IRInputToolResultItem {
  readonly type: 'tool_result'; // All
  readonly call_id?: string; // All
  readonly name?: string; // GenerateContent
  // Strings stay opaque; arrays preserve structured multimodal output.
  readonly output: TextValue | readonly IRInputToolResultContentPart[]; // All
  readonly tool_kind?: 'function' | 'custom'; // ChatCompletions, Responses
  readonly is_error?: boolean; // Messages, Responses
}

// All
export type IRInputToolResultContentPart = IRInputTextPart | IRInputImagePart | IRInputFilePart | IRInputDocumentPart;
