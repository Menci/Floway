import { gzipSync } from 'node:zlib';

export interface TarEntry {
  readonly name: string;
  readonly data: Uint8Array;
  readonly mode?: number;
}

const DETERMINISTIC_MTIME_SECONDS = Math.floor(Date.parse('2020-01-01T00:00:00.000Z') / 1000);
const BLOCK_SIZE = 512;

const writeUtf8 = (buf: Uint8Array, offset: number, length: number, value: string): void => {
  const bytes = Buffer.from(value, 'utf8');
  if (bytes.length > length) {
    throw new Error(`Tar header field overflow: "${value}" exceeds ${length} bytes`);
  }
  buf.set(bytes, offset);
};

const writeOctal = (buf: Uint8Array, offset: number, length: number, value: number): void => {
  const octal = value.toString(8).padStart(length - 1, '0');
  if (octal.length > length - 1) {
    throw new Error(`Tar octal value ${value} exceeds field width ${length}`);
  }
  writeUtf8(buf, offset, length - 1, octal);
  buf[offset + length - 1] = 0;
};

const splitUstarPath = (fullPath: string): { readonly name: string; readonly prefix: string } => {
  if (Buffer.byteLength(fullPath, 'utf8') <= 100) {
    return { name: fullPath, prefix: '' };
  }
  const slashIndex = fullPath.lastIndexOf('/', 155);
  if (slashIndex <= 0) {
    throw new Error(`Tar entry path "${fullPath}" cannot be split into POSIX ustar prefix/name`);
  }
  const prefix = fullPath.slice(0, slashIndex);
  const name = fullPath.slice(slashIndex + 1);
  if (Buffer.byteLength(prefix, 'utf8') > 155 || Buffer.byteLength(name, 'utf8') > 100) {
    throw new Error(`Tar entry path "${fullPath}" exceeds POSIX ustar limits (prefix<=155, name<=100)`);
  }
  return { name, prefix };
};

const createHeader = (entry: TarEntry): Uint8Array => {
  const header = new Uint8Array(BLOCK_SIZE);
  const { name, prefix } = splitUstarPath(entry.name);
  const mode = entry.mode ?? 0o644;

  writeUtf8(header, 0, 100, name);
  writeOctal(header, 100, 8, mode);
  writeOctal(header, 108, 8, 0);
  writeOctal(header, 116, 8, 0);
  writeOctal(header, 124, 12, entry.data.byteLength);
  writeOctal(header, 136, 12, DETERMINISTIC_MTIME_SECONDS);
  // Checksum placeholder: 8 spaces while summing header bytes.
  header.fill(0x20, 148, 156);
  header[156] = 0x30; // '0' regular file
  writeUtf8(header, 257, 6, 'ustar\0');
  writeUtf8(header, 263, 2, '00');
  writeUtf8(header, 345, 155, prefix);

  let checksum = 0;
  for (let i = 0; i < BLOCK_SIZE; i += 1) checksum += header[i]!;
  const checksumStr = checksum.toString(8).padStart(6, '0');
  writeUtf8(header, 148, 6, checksumStr);
  header[154] = 0;
  header[155] = 0x20;

  return header;
};

export const createDeterministicTgz = (entries: readonly TarEntry[]): Uint8Array => {
  const sorted = [...entries].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  const chunks: Uint8Array[] = [];

  for (const entry of sorted) {
    chunks.push(createHeader(entry));
    if (entry.data.byteLength > 0) {
      chunks.push(entry.data);
      const remainder = entry.data.byteLength % BLOCK_SIZE;
      if (remainder !== 0) {
        chunks.push(new Uint8Array(BLOCK_SIZE - remainder));
      }
    }
  }

  // Standard tar end-of-archive marker: two zeroed 512-byte blocks.
  chunks.push(new Uint8Array(BLOCK_SIZE * 2));

  const totalLength = chunks.reduce((sum, chunk) => sum + chunk.byteLength, 0);
  const tarBuffer = new Uint8Array(totalLength);
  let offset = 0;
  for (const chunk of chunks) {
    tarBuffer.set(chunk, offset);
    offset += chunk.byteLength;
  }

  const gzipped = gzipSync(tarBuffer, { level: 9 });
  // Zero gzip header mtime (RFC 1952 offsets 4..7) and pin the OS byte (offset 9)
  // to Unix (0x03) for cross-platform byte-for-byte determinism.
  gzipped[4] = 0;
  gzipped[5] = 0;
  gzipped[6] = 0;
  gzipped[7] = 0;
  gzipped[9] = 0x03; // Unix
  return new Uint8Array(gzipped.buffer, gzipped.byteOffset, gzipped.byteLength);
};
