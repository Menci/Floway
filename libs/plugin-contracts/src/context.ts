import type { PluginFileStore, PluginKvStore } from './storage.ts';

/** Base context passed to both server and browser plugin `setup(ctx)` entrypoints. */
export interface PluginBaseContext {
  /** Manifest ID of the plugin being initialized. */
  readonly pluginId: string;
}

/**
 * Server-side context passed to `setup(ctx)`.
 *
 * Capture `kv` and `files` during `setup(ctx)` and invoke them inside runtime
 * handlers, routes, or scheduled tasks; storage I/O during dry-run preflight
 * or `setup(ctx)` itself rejects.
 */
export interface PluginServerContext extends PluginBaseContext {
  /** Per-plugin isolated JSON key-value store. */
  readonly kv: PluginKvStore;
  /** Per-plugin isolated binary/text file store. */
  readonly files: PluginFileStore;
}
