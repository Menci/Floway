import type { JsonSpillSchema } from '@floway-dev/json-shared';

const OPENAI_RESPONSES_CONTENT_PART_FIELDS = {
  text: true,
  refusal: true,
  image_url: true,
  file_data: true,
  file_url: true,
  audio_url: true,
} as const satisfies Readonly<Record<string, JsonSpillSchema>>;

const OPENAI_RESPONSES_TOOL_SPILL_SCHEMA = {
  fields: {
    input_image_mask: {
      fields: {
        image_url: true,
      },
    },
  },
} as const satisfies JsonSpillSchema;

export const OPENAI_RESPONSES_ITEM_SPILL_SCHEMA = {
  fields: {
    content: {
      text: true,
      items: {
        fields: OPENAI_RESPONSES_CONTENT_PART_FIELDS,
      },
    },
    output: {
      text: true,
      fields: {
        image_url: true,
      },
      items: {
        fields: {
          ...OPENAI_RESPONSES_CONTENT_PART_FIELDS,
          stdout: true,
          stderr: true,
        },
      },
    },
    input: true,
    summary: {
      items: {
        fields: {
          text: true,
        },
      },
    },
    results: {
      items: {
        fields: {
          text: true,
        },
      },
    },
    tools: {
      items: OPENAI_RESPONSES_TOOL_SPILL_SCHEMA,
    },
    code: true,
    result: true,
    revised_prompt: true,
    outputs: {
      items: {
        fields: {
          logs: true,
          url: true,
        },
      },
    },
    operation: {
      fields: {
        diff: true,
      },
    },
    error: true,
  },
} as const satisfies JsonSpillSchema;

export const OPENAI_RESPONSES_PAYLOAD_SPILL_SCHEMA = {
  fields: {
    instructions: true,
    input: {
      text: true,
      items: OPENAI_RESPONSES_ITEM_SPILL_SCHEMA,
    },
    tools: {
      items: OPENAI_RESPONSES_TOOL_SPILL_SCHEMA,
    },
  },
} as const satisfies JsonSpillSchema;

export const OPENAI_RESPONSES_WS_CREATE_SPILL_SCHEMA = {
  fields: {
    ...OPENAI_RESPONSES_PAYLOAD_SPILL_SCHEMA.fields,
    response: OPENAI_RESPONSES_PAYLOAD_SPILL_SCHEMA,
  },
} as const satisfies JsonSpillSchema;
