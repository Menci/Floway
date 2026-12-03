import { describe, expect, it } from 'vitest';

import { encodeMultipartFormData } from '../src/multipart.ts';

describe('encodeMultipartFormData', () => {
  it('encodes text and binary file fields, escaping quotes and newlines in names and filenames', async () => {
    const rawBytes = new Uint8Array([0, 1, 2, 13, 10, 255]);
    const encoded = encodeMultipartFormData([
      { name: 'prompt', value: 'hello world' },
      { name: 'quoted"name\r\n', value: 'escaped' },
      {
        name: 'file',
        value: {
          name: 'clip"1\r\n.bin',
          mediaType: '',
          bytes: rawBytes,
        },
      },
    ]);

    expect(encoded.contentType.startsWith('multipart/form-data; boundary=----FlowayBoundary')).toBe(true);
    const decodedText = new TextDecoder().decode(encoded.body);
    expect(decodedText).toContain('name="quoted%22name%0D%0A"');
    expect(decodedText).toContain('filename="clip%221%0D%0A.bin"');
    expect(decodedText).toContain('Content-Type: application/octet-stream');

    const form = await new Response(new Uint8Array(encoded.body), {
      headers: { 'content-type': encoded.contentType },
    }).formData();
    expect(form.get('prompt')).toBe('hello world');
    const uploaded = form.get('file') as File;
    expect(uploaded.type).toBe('application/octet-stream');
    expect(new Uint8Array(await uploaded.arrayBuffer())).toEqual(rawBytes);
  });

  it('rejects CR/LF injection in file mediaType', () => {
    expect(() => encodeMultipartFormData([
      {
        name: 'file',
        value: {
          name: 'bad.png',
          mediaType: 'image/png\r\nX-Injected: yes',
          bytes: new Uint8Array([1]),
        },
      },
    ])).toThrow(TypeError);
  });
});
