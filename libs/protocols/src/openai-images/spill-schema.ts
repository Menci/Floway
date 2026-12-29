import type { JsonSpillSchema } from '@floway-dev/json-shared';

export const OPENAI_IMAGES_EDITS_PAYLOAD_SPILL_SCHEMA = {
  fields: {
    images: {
      items: {
        fields: {
          image_url: true,
        },
      },
    },
    mask: {
      fields: {
        image_url: true,
      },
    },
  },
} as const satisfies JsonSpillSchema;
