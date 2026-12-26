import type { OpenAIResponsesCompactionResultEx } from './compact.ts';
import type { OpenAIResponsesFunctionTool, OpenAIResponsesResultEx, OpenAIResponsesStreamEventEx, OpenAIResponsesTool } from './index.ts';
import type { MaybeRaw } from '@floway-dev/json-shared';

// The shape a client-facing OpenAI Responses body must have, derived from
// `OpenAIResponsesResultEx` rather than restated beside it. `OpenAIResponsesResultEx` models
// four things at once — what an arbitrary upstream sent, what a translator
// assembles mid-stream, what reaches a client, and (under
// `object: 'response.compaction'`) a different resource entirely — so its
// resource keys are optional. Only the client-facing role has to satisfy
// `ResponseResource.required`, and only at the last stage before
// serialization.
//
// Deriving means the two cannot drift: a field added to `OpenAIResponsesResultEx`
// widens these types automatically. The only hand-maintained artefacts are the
// two key unions below, which transcribe the schema and change when it does.
// https://github.com/openresponses/openresponses/blob/92c12d96d7b61d6d15e2214daa5e9c6000ab6e1c/public/openapi/openapi.json#L2691-L2723
//
// `ResponseResource.required` lists 31 keys. Seven of them (`id`, `object`,
// `model`, `output`, `status`, `error`, `incomplete_details`) are already
// non-optional on `OpenAIResponsesResultEx`. The remaining 24 are split below by the
// single bit that decides how an absent value may be spelled on the wire:
// whether the slot carries a `null` alternative.

// Required with no `null` alternative: absence has no spelling at all, so a
// value must be stated.
type ResponseResourceStatedKey =
  | 'created_at'
  | 'tools'
  | 'tool_choice'
  | 'truncation'
  | 'parallel_tool_calls'
  | 'text'
  | 'top_p'
  | 'presence_penalty'
  | 'frequency_penalty'
  | 'top_logprobs'
  | 'temperature'
  | 'store'
  | 'background'
  | 'service_tier'
  | 'metadata';

// Required with a `null` alternative: `null` IS the schema's spelling for
// absence, so nothing has to be invented — only present.
type ResponseResourceNullableKey =
  | 'completed_at'
  | 'previous_response_id'
  | 'instructions'
  | 'reasoning'
  | 'usage'
  | 'max_output_tokens'
  | 'max_tool_calls'
  | 'safety_identifier'
  | 'prompt_cache_key';

// `Usage` requires both breakdowns whenever it is an object.
// https://github.com/openresponses/openresponses/blob/92c12d96d7b61d6d15e2214daa5e9c6000ab6e1c/public/openapi/openapi.json#L2384-L2429
type OpenAIResponsesUsage = NonNullable<OpenAIResponsesResultEx['usage']>;
export type ClientOpenAIResponsesUsage =
  Omit<OpenAIResponsesUsage, 'input_tokens_details' | 'output_tokens_details'>
  & Required<Pick<OpenAIResponsesUsage, 'input_tokens_details' | 'output_tokens_details'>>;

// `TextField` requires `format`.
// https://github.com/openresponses/openresponses/blob/92c12d96d7b61d6d15e2214daa5e9c6000ab6e1c/public/openapi/openapi.json#L2298-L2319
type OpenAIResponsesTextField = NonNullable<OpenAIResponsesResultEx['text']>;
export type ClientOpenAIResponsesTextField = OpenAIResponsesTextField & Required<Pick<OpenAIResponsesTextField, 'format'>>;

// `Reasoning` requires `effort` and `summary`.
// https://github.com/openresponses/openresponses/blob/92c12d96d7b61d6d15e2214daa5e9c6000ab6e1c/public/openapi/openapi.json#L2320-L2359
type OpenAIResponsesReasoning = NonNullable<OpenAIResponsesResultEx['reasoning']>;
export type ClientOpenAIResponsesReasoning = OpenAIResponsesReasoning & Required<Pick<OpenAIResponsesReasoning, 'effort' | 'summary'>>;

// `FunctionTool` requires `description`, `parameters` and `strict` on the
// response side while the request side leaves all three optional. Distributive
// so every other member of the tool union passes through unchanged and the
// union stays discriminable on `type`.
// https://github.com/openresponses/openresponses/blob/92c12d96d7b61d6d15e2214daa5e9c6000ab6e1c/public/openapi/openapi.json#L2141-L2192
export type ClientOpenAIResponsesTool =
  OpenAIResponsesTool extends infer Tool
    ? Tool extends { type: 'function' }
      ? Tool & Required<Pick<OpenAIResponsesFunctionTool, 'description' | 'parameters' | 'strict'>>
      : Tool
    : never;

// Named for the schema's own `ResponseResource`, hence the singular `Response`
// where the protocol-shaped siblings above carry `OpenAI Responses`.
//
// Reading an optional key yields its declared type plus `undefined`, and `-?`
// over a key union outside `keyof` does not take that `undefined` back out, so
// each mapping removes it explicitly. What remains is exactly the distinction
// the two key unions draw: a stated key becomes present and non-null, a
// nullable key becomes present and possibly null.
export type ClientResponseResource =
  Omit<OpenAIResponsesResultEx, ResponseResourceStatedKey | ResponseResourceNullableKey>
  & { [K in ResponseResourceStatedKey]-?: NonNullable<OpenAIResponsesResultEx[K]> }
  & { [K in ResponseResourceNullableKey]-?: Exclude<OpenAIResponsesResultEx[K], undefined> | null }
  & {
    tools: ClientOpenAIResponsesTool[];
    text: ClientOpenAIResponsesTextField;
    reasoning: ClientOpenAIResponsesReasoning | null;
    usage: ClientOpenAIResponsesUsage | null;
  };

// `/responses/compact` answers with a resource of its own. `CompactResource`
// requires `id`, `object`, `output`, `created_at` and `usage` — five keys, none
// of them a request echo. `object` and `usage` are the two keys the two
// resources spell differently: the enum value changes, and `ResponseResource`
// gives `usage` a `null` alternative where this one does not, so a compaction
// must state token counts. The schema forbids no extras, so keys the upstream
// sent beyond these ride through.
// https://github.com/openresponses/openresponses/blob/92c12d96d7b61d6d15e2214daa5e9c6000ab6e1c/public/openapi/openapi.json#L3935-L4008
export type ClientOpenAIResponsesCompaction =
  Omit<OpenAIResponsesCompactionResultEx, 'object' | 'created_at' | 'usage'>
  & { object: 'response.compaction'; created_at: MaybeRaw<number>; usage: ClientOpenAIResponsesUsage; status?: OpenAIResponsesResultEx['status'] };

// Every resource-bearing member of the stream union, re-declared with the
// completed resource. Distributive so each member keeps its `type` literal.
// A `response.*` event added to `OpenAIResponsesStreamEventEx` is narrowed
// automatically.
type WithClientResource<Event> = Event extends { response: OpenAIResponsesResultEx }
  ? Omit<Event, 'response'> & { response: ClientResponseResource }
  : Event;

export type ClientOpenAIResponsesStreamEvent = WithClientResource<OpenAIResponsesStreamEventEx>;
