// Hand-rolled ambient declaration for the subset of `cloudflare:workers` used
// by the Cloudflare composition root; the workspace intentionally does not
// depend on the full `@cloudflare/workers-types` (sibling files follow the
// same pattern for `cloudflare:sockets` and the WebSocket surface).
//
// Production code at `platforms/cloudflare/src/execution-do.ts`
// does `import { DurableObject } from 'cloudflare:workers'` so the CF runtime
// recognizes the subclass as a Durable Object; tests resolve
// the same import through `__tests__/test-utils/cloudflare-workers-stub.ts`
// via the alias in `platforms/cloudflare/vitest.config.ts`.

declare module 'cloudflare:workers' {
  // The runtime stores `(ctx, env)` on `this` for us; we
  // declare them as `protected` so the actor body can read `this.ctx`.
  export abstract class DurableObject<Env = unknown> {
    protected ctx: DurableObjectState;
    protected env: Env;
    constructor(ctx: DurableObjectState, env: Env);
  }
}

// The runtime surface used for hibernatable WebSockets.
interface DurableObjectState {
  acceptWebSocket(server: WebSocket): void;
  getWebSockets(): WebSocket[];
}

// Cloudflare extends Web Crypto with a constant-time comparison primitive.
// https://developers.cloudflare.com/workers/runtime-apis/web-crypto/#timingsafeequal
interface SubtleCrypto {
  timingSafeEqual(a: Uint8Array, b: Uint8Array): boolean;
}

// Workers-specific identity TransformStream enforcing an exact byte length so
// fetch() and R2Bucket.put() can frame streamed bodies without buffering.
// https://developers.cloudflare.com/workers/runtime-apis/streams/transformstream/#fixedlengthstream
interface FixedLengthStreamConstructor {
  new(contentLength: number): {
    readable: ReadableStream<Uint8Array>;
    writable: WritableStream<ArrayBuffer | ArrayBufferView>;
  };
}

declare const FixedLengthStream: FixedLengthStreamConstructor;
