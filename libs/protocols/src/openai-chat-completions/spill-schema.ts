import type { JsonSpillSchema } from '@floway-dev/json-shared';

export const OPENAI_CHAT_COMPLETIONS_PAYLOAD_SPILL_SCHEMA = {
  fields: {
    prediction: {
      fields: {
        content: {
          text: true,
          items: {
            fields: {
              text: true,
            },
          },
        },
      },
    },
    messages: {
      items: {
        fields: {
          content: {
            text: true,
            items: {
              fields: {
                text: true,
                refusal: true,
                image_url: {
                  fields: {
                    url: true,
                  },
                },
                input_audio: {
                  fields: {
                    data: true,
                  },
                },
                file: {
                  fields: {
                    file_data: true,
                  },
                },
              },
            },
          },
          refusal: true,
          reasoning: true,
          reasoning_text: true,
          reasoning_content: true,
          tool_calls: {
            items: {
              fields: {
                custom: {
                  fields: {
                    input: true,
                  },
                },
              },
            },
          },
        },
      },
    },
  },
} as const satisfies JsonSpillSchema;
