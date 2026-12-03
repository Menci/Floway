const utf8Encoder = new TextEncoder();
const utf8Decoder = new TextDecoder();

// Cuts `content` to at most `maxBytes` UTF-8 bytes at a codepoint boundary.
// Walks back over continuation bytes (0x80-0xBF) so the cut never lands
// mid-codepoint.
export const truncateUtf8 = (
  content: string,
  maxBytes: number,
): { readonly content: string; readonly truncated: boolean; readonly fullContentBytes: number } => {
  const bytes = utf8Encoder.encode(content);
  if (bytes.length <= maxBytes) return { content, truncated: false, fullContentBytes: bytes.length };

  let cut = maxBytes;
  while (cut > 0 && (bytes[cut]! & 0xc0) === 0x80) cut -= 1;

  return {
    content: utf8Decoder.decode(bytes.subarray(0, cut)),
    truncated: true,
    fullContentBytes: bytes.length,
  };
};

// Cuts a UTF-16 string to at most `max` code units without splitting a
// trailing high surrogate.
export const truncatePreservingCodePoints = (value: string, max: number): string => {
  if (value.length <= max) return value;
  let end = max;
  const lastCode = value.charCodeAt(end - 1);
  if (lastCode >= 0xD800 && lastCode <= 0xDBFF) end -= 1;
  return value.slice(0, end);
};
