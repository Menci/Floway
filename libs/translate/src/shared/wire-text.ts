import type { TextValue } from '@floway-dev/protocols/common';

// `LazyText` rides inside canonical wire slots until outbound serialization so
// translation and lowering preserve spilled blobs in O(1).
export const asWireText = (value: TextValue): string => value as unknown as string;
