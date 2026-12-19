import type { Config } from '@react-router/dev/config';

export default {
  // No runtime server rendering. The root route is still prerendered at build
  // time into index.html, which is what puts the boot screen on screen before
  // the bundle parses.
  ssr: false,
  // Keep each lazy route self-contained instead of emitting separate chunks for
  // its component, client loader, and client action exports.
  splitRouteModules: false,
  // Pass `entry.client.tsx` and every route module into Vite's
  // `optimizeDeps.entries` so cold startup discovers third-party dependencies
  // across `web/*` and browser-safe workspace packages up front, avoiding
  // mid-session re-optimization and `504 Outdated Optimize Dep` reloads.
  // https://github.com/remix-run/react-router/blob/react-router%408.3.0/packages/react-router-dev/vite/optimize-deps-entries.ts#L6-L26
  future: {
    unstable_optimizeDeps: true,
  },
  appDirectory: 'src',
  // Client output lands in dist/client, which wrangler's assets.directory and
  // the Docker web stage both read.
  buildDirectory: 'dist',
} satisfies Config;
