import { expect, test } from 'vitest';

import { serializeHttpRequestBody } from '../../src/http/body.ts';
import { getHeader } from '@floway-dev/pipeline';
import type { UploadedFile } from '@floway-dev/protocols/common';

const textEncoder = new TextEncoder();

test('serializeHttpRequestBody encodes multipart parts into RFC 7578 form-data preserving repeated fields and file bytes', async () => {
  const file: UploadedFile = {
    name: 'meeting.wav',
    mediaType: 'audio/wav',
    bytes: new Uint8Array([1, 2, 3, 4]),
  };
  const wire = serializeHttpRequestBody({
    kind: 'multipart',
    parts: [
      { name: 'file', value: file },
      { name: 'tag[]', value: 'a' },
      { name: 'tag[]', value: 'b' },
      { name: 'model', value: 'upstream-model' },
    ],
  }, []);

  const contentType = getHeader(wire.headers, 'content-type') ?? '';
  expect(contentType.startsWith('multipart/form-data; boundary=')).toBe(true);
  const form = await new Response(wire.body!.slice(), { headers: { 'content-type': contentType } }).formData();
  expect([...form.keys()]).toEqual(['file', 'tag[]', 'tag[]', 'model']);
  expect(form.getAll('tag[]')).toEqual(['a', 'b']);
  expect(form.get('model')).toBe('upstream-model');
  const uploaded = form.get('file');
  expect(uploaded).toBeInstanceOf(File);
  if (uploaded instanceof File) {
    expect(uploaded.name).toBe('meeting.wav');
    expect(uploaded.type).toBe('audio/wav');
    expect(new Uint8Array(await uploaded.arrayBuffer())).toEqual(file.bytes);
  }
});

test('serializeHttpRequestBody encodes JSON body and stamps content-type when absent', () => {
  const wire = serializeHttpRequestBody({ kind: 'json', value: { hello: 'world' } }, []);
  expect(getHeader(wire.headers, 'content-type')).toBe('application/json');
  expect(wire.body).toEqual(textEncoder.encode('{"hello":"world"}'));
});
