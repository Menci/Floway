import type { JsonSpillSchema } from '@floway-dev/json-shared';

const ANTHROPIC_LEAF_SOURCE_SPILL_SCHEMA = {
  fields: {
    data: true,
    url: true,
  },
} as const satisfies JsonSpillSchema;

const ANTHROPIC_SOURCE_SPILL_SCHEMA = {
  fields: {
    data: true,
    url: true,
    content: {
      text: true,
      items: {
        fields: {
          text: true,
          source: ANTHROPIC_LEAF_SOURCE_SPILL_SCHEMA,
        },
      },
    },
  },
} as const satisfies JsonSpillSchema;

const ANTHROPIC_TOOL_RESULT_BLOCK_SPILL_SCHEMA = {
  fields: {
    text: true,
    source: ANTHROPIC_SOURCE_SPILL_SCHEMA,
    content: {
      items: {
        fields: {
          text: true,
        },
      },
    },
  },
} as const satisfies JsonSpillSchema;

const ANTHROPIC_CONTENT_BLOCK_SPILL_SCHEMA = {
  fields: {
    text: true,
    thinking: true,
    source: ANTHROPIC_SOURCE_SPILL_SCHEMA,
    content: {
      text: true,
      items: ANTHROPIC_TOOL_RESULT_BLOCK_SPILL_SCHEMA,
    },
  },
} as const satisfies JsonSpillSchema;

export const ANTHROPIC_MESSAGES_PAYLOAD_SPILL_SCHEMA = {
  fields: {
    system: {
      text: true,
      items: {
        fields: {
          text: true,
        },
      },
    },
    messages: {
      items: {
        fields: {
          content: {
            text: true,
            items: ANTHROPIC_CONTENT_BLOCK_SPILL_SCHEMA,
          },
        },
      },
    },
  },
} as const satisfies JsonSpillSchema;
