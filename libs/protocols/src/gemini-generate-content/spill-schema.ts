import type { JsonSpillSchema } from '@floway-dev/json-shared';

const GEMINI_PART_SPILL_SCHEMA = {
  fields: {
    text: true,
    inlineData: {
      fields: {
        data: true,
      },
    },
    fileData: {
      fields: {
        fileUri: true,
      },
    },
    functionResponse: {
      fields: {
        parts: {
          items: {
            fields: {
              inlineData: {
                fields: {
                  data: true,
                },
              },
            },
          },
        },
      },
    },
  },
} as const satisfies JsonSpillSchema;

const GEMINI_CONTENT_SPILL_SCHEMA = {
  fields: {
    parts: {
      items: GEMINI_PART_SPILL_SCHEMA,
    },
  },
} as const satisfies JsonSpillSchema;

export const GEMINI_GENERATE_CONTENT_PAYLOAD_SPILL_SCHEMA = {
  fields: {
    contents: {
      items: GEMINI_CONTENT_SPILL_SCHEMA,
    },
    systemInstruction: GEMINI_CONTENT_SPILL_SCHEMA,
  },
} as const satisfies JsonSpillSchema;

export const GEMINI_COUNT_TOKENS_PAYLOAD_SPILL_SCHEMA = {
  fields: {
    contents: {
      items: GEMINI_CONTENT_SPILL_SCHEMA,
    },
    generateContentRequest: GEMINI_GENERATE_CONTENT_PAYLOAD_SPILL_SCHEMA,
  },
} as const satisfies JsonSpillSchema;

// Shared Gemini HTTP route serves both `:generateContent` /
// `:streamGenerateContent` (`contents`, `systemInstruction`) and
// `:countTokens` (`contents`, `generateContentRequest`).
export const GEMINI_GENERATE_CONTENT_ROUTE_SPILL_SCHEMA = {
  fields: {
    contents: {
      items: GEMINI_CONTENT_SPILL_SCHEMA,
    },
    systemInstruction: GEMINI_CONTENT_SPILL_SCHEMA,
    generateContentRequest: GEMINI_GENERATE_CONTENT_PAYLOAD_SPILL_SCHEMA,
  },
} as const satisfies JsonSpillSchema;
