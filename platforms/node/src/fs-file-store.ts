import { mkdirSync } from 'node:fs';
import { mkdir, open, readFile, rm, writeFile, type FileHandle } from 'node:fs/promises';
import { dirname, isAbsolute, resolve, sep } from 'node:path';

import {
  validateFileStoreByteRange,
  type FileStore,
  type FileStoreByteRange,
} from '@floway-dev/platform';

const READ_CHUNK_SIZE = 64 * 1024;

// Filesystem-backed FileStore. Every key resolves to a path under `root`.
// Keys use forward-slash POSIX separators (matching R2's surface) and are
// translated to native path segments on the way in/out so the same key reads
// identically on Windows and POSIX hosts.
//
// Threat model: `root` (`FLOWAY_FILES_DIR`) is gateway-trusted. Everything
// dumped here is data the gateway already holds in its database (API keys,
// upstream credentials, request payloads); fs-level access to this directory
// is already equivalent to gateway compromise. We deliberately do not mode
// 0o600 / 0o700 the writes — bodies are stored verbatim and the OS-level
// confidentiality boundary belongs to the operator (umask, mount perms,
// dedicated user). The dashboard redacts sensitive headers at render time
// for human display, but the on-disk record stays untouched so an operator
// can replay or diff against upstream byte-for-byte.
export class FsFileStore implements FileStore {
  private readonly root: string;

  constructor(root: string) {
    // Resolve once so `pathFor` can verify resolved paths still live under it.
    this.root = resolve(root);
    // Ensure the root exists so the first put() doesn't race against a missing
    // directory and so tests / fresh deploys see a consistent structure.
    mkdirSync(this.root, { recursive: true });
  }

  async put(key: string, body: Uint8Array): Promise<void> {
    const path = this.pathFor(key);
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, body);
  }

  async putStream(key: string, body: ReadableStream<Uint8Array>): Promise<void> {
    const path = this.pathFor(key);
    const reader = body.getReader();
    let handle: FileHandle | null = null;
    let succeeded = false;
    try {
      await mkdir(dirname(path), { recursive: true });
      handle = await open(path, 'w');
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        if (!(value instanceof Uint8Array)) {
          throw new TypeError('FsFileStore: putStream yielded a non-Uint8Array chunk');
        }
        let offset = 0;
        while (offset < value.byteLength) {
          const { bytesWritten } = await handle.write(value, offset, value.byteLength - offset);
          if (bytesWritten === 0) {
            throw new Error(`FsFileStore: short write for key=${key}`);
          }
          offset += bytesWritten;
        }
      }
      succeeded = true;
    } catch (error) {
      try {
        await reader.cancel(error);
      } catch {
        // Preserve the causal stream or write failure.
      }
      throw error;
    } finally {
      reader.releaseLock();
      if (handle !== null) {
        let closeError: unknown;
        try {
          await handle.close();
        } catch (error) {
          closeError = error;
        }
        if (!succeeded) {
          await rm(path, { force: true }).catch(() => {});
        } else if (closeError !== undefined) {
          await rm(path, { force: true }).catch(() => {});
          throw closeError;
        }
      }
    }
  }

  async get(key: string, range?: FileStoreByteRange): Promise<Uint8Array | null> {
    if (range === undefined) {
      try {
        return new Uint8Array(await readFile(this.pathFor(key)));
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code === 'ENOENT') return null;
        throw e;
      }
    }

    const valid = validateFileStoreByteRange(range);
    let handle: FileHandle;
    try {
      handle = await open(this.pathFor(key), 'r');
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw e;
    }

    try {
      if (valid.length === 0) return new Uint8Array(0);
      const out = new Uint8Array(valid.length);
      let filled = 0;
      while (filled < valid.length) {
        const { bytesRead } = await handle.read(out, filled, valid.length - filled, valid.offset + filled);
        if (bytesRead === 0) break;
        filled += bytesRead;
      }
      return filled === valid.length ? out : out.slice(0, filled);
    } finally {
      await handle.close();
    }
  }

  async getStream(key: string, range?: FileStoreByteRange): Promise<ReadableStream<Uint8Array> | null> {
    const valid = range === undefined ? null : validateFileStoreByteRange(range);
    let handle: FileHandle;
    try {
      handle = await open(this.pathFor(key), 'r');
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw e;
    }

    if (valid?.length === 0) {
      await handle.close();
      return new ReadableStream<Uint8Array>({
        start(controller) {
          controller.close();
        },
      });
    }

    let position = valid?.offset ?? 0;
    let remaining = valid?.length ?? Infinity;
    let cancelled = false;
    let activeRead: Promise<unknown> | null = null;
    let closePromise: Promise<void> | null = null;

    const closeHandle = (): Promise<void> => {
      closePromise ??= (async () => {
        if (activeRead !== null) {
          await activeRead.catch(() => {});
        }
        await handle.close();
      })();
      return closePromise;
    };

    return new ReadableStream<Uint8Array>({
      async pull(controller) {
        if (cancelled) return;
        if (remaining <= 0) {
          try {
            await closeHandle();
          } catch (error) {
            if (!cancelled) controller.error(error);
            return;
          }
          if (!cancelled) controller.close();
          return;
        }
        const chunkSize = Math.min(READ_CHUNK_SIZE, remaining);
        const buffer = new Uint8Array(chunkSize);
        const readPromise = handle.read(buffer, 0, buffer.byteLength, position);
        activeRead = readPromise;
        let bytesRead: number;
        try {
          ({ bytesRead } = await readPromise);
        } catch (error) {
          if (activeRead === readPromise) activeRead = null;
          await closeHandle().catch(() => {});
          if (!cancelled) controller.error(error);
          return;
        }
        if (activeRead === readPromise) activeRead = null;
        if (cancelled) return;
        if (bytesRead === 0) {
          try {
            await closeHandle();
          } catch (error) {
            if (!cancelled) controller.error(error);
            return;
          }
          if (!cancelled) controller.close();
          return;
        }
        position += bytesRead;
        remaining -= bytesRead;
        controller.enqueue(bytesRead === buffer.byteLength ? buffer : buffer.slice(0, bytesRead));
      },
      async cancel() {
        cancelled = true;
        await closeHandle();
      },
    }, { highWaterMark: 0 });
  }

  async deleteKeys(keys: readonly string[]): Promise<void> {
    await Promise.all(keys.map(async key => await rm(this.pathFor(key), { force: true })));
  }

  // Resolve a key against `root` and reject paths that escape it. Even though
  // the FileStore contract treats keys as opaque, callers are not required
  // to scrub user-controlled segments and a `..`-laden key would otherwise
  // walk to arbitrary host paths under R2 it would simply be a strange key.
  private pathFor(key: string): string {
    if (isAbsolute(key)) throw new Error(`FsFileStore: absolute keys are not supported (${key})`);
    const path = resolve(this.root, ...key.split('/'));
    if (path !== this.root && !path.startsWith(this.root + sep)) {
      throw new Error(`FsFileStore: key escapes root (${key})`);
    }
    return path;
  }
}
