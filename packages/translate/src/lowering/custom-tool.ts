export const MAX_LOWERED_CUSTOM_TOOL_NAME_LENGTH = 64;

export type CustomToolFormatSpec =
  | { readonly type: 'text' }
  | {
    readonly type: 'grammar';
    readonly definition: string;
    readonly syntax: string;
  };

export class CustomToolLoweringError extends Error {
  readonly param: string;

  constructor(message: string, param: string) {
    super(message);
    this.name = 'CustomToolLoweringError';
    this.param = param;
  }
}

// Wrap freeform `custom` tools as single-string JSON-schema function tools.
// A grammar definition becomes a syntax-labeled prompt hint; downstream
// enforcement remains provider-dependent.
// https://github.com/openai/openai-node/blob/7423ac3e9351c46300cd094479cded5551a72eb4/src/resources/responses/responses.ts
export const buildCustomToolInputSchema = (format?: CustomToolFormatSpec): Record<string, unknown> & { type: 'object' } => {
  const definition = format?.type === 'grammar' ? format.definition : undefined;
  const sourceSyntax = format?.type === 'grammar' && format.syntax !== '' ? format.syntax : undefined;
  const syntax = sourceSyntax === 'lark' ? 'Lark grammar' : sourceSyntax === 'regex' ? 'Regex' : sourceSyntax === undefined ? 'Grammar' : `Grammar (${sourceSyntax})`;
  return {
    type: 'object',
    additionalProperties: false,
    required: ['input'],
    properties: {
      input: {
        type: 'string',
        ...(definition && definition.length > 0 ? { description: `${syntax}: ${definition}` } : {}),
      },
    },
  };
};

export const wrapCustomToolInput = (input: string): string => JSON.stringify({ input });

// Extract custom input from the single-input function wrapper. Preserve
// malformed wrappers as raw freeform input so the client can handle the call
// without terminating generation.
export const unwrapCustomToolInput = (wrappedArguments: string): string => {
  if (wrappedArguments.length === 0) return '';
  let parsed: unknown;
  try {
    parsed = JSON.parse(wrappedArguments);
  } catch {
    return wrappedArguments;
  }
  if (typeof parsed === 'object' && parsed !== null && 'input' in parsed && typeof parsed.input === 'string') return parsed.input;
  console.warn('Custom tool wrapper has no string input; returning the entire JSON value as freeform input.');
  return wrappedArguments;
};

// Allocate a wire function name for a lowered `custom` tool in a scope that
// may already declare a `function` tool of the same name. Keeps the bare name
// unchanged unless a `function` tool occupies it, then appends `_2`, `_3`, ...
// while staying within the wire name length limit.
export const allocateLoweredCustomToolName = (
  name: string,
  functionNames: ReadonlySet<string> | undefined,
  taken: Set<string>,
  maxLength = MAX_LOWERED_CUSTOM_TOOL_NAME_LENGTH,
): string => {
  if (!functionNames?.has(name)) {
    taken.add(name);
    return name;
  }
  for (let suffix = 2; ; suffix++) {
    const ending = `_${suffix}`;
    const candidate = `${name.slice(0, maxLength - ending.length)}${ending}`;
    if (!taken.has(candidate)) {
      taken.add(candidate);
      return candidate;
    }
  }
};
