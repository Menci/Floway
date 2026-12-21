---
name: run-local-demo
description: Start, inspect, and stop a local Floway demo from the current worktree. Use when a human asks for a local demo instance, a live dashboard, an end-to-end local check, or a review instance that should remain available during a task.
---

# Run a Local Demo

Keep one local instance per worktree. The instance comprises a Node gateway and
the web dashboard served by Vite. Its state lives in `.tmp/run-local-demo/`
inside that worktree; the lifecycle implementation lives in `tools/repo`.

## Start

1. Work from the root of the checkout that contains the change being reviewed.
2. Run the launcher with the default Node runtime:

   ```bash
   pnpm --silent --filter @floway-dev/tools run local-demo up
   ```

   Use `--runtime workerd` only when the task specifically exercises behavior
   that exists on Cloudflare Workers and cannot be observed through Node. Do not
   choose workerd for ordinary dashboard, control-plane, API, upstream, or
   translation work.

3. Read the launcher's result. It prints the dashboard URL, the API origin,
   and the authentication mode after it has verified all of them. If it exits
   unsuccessfully, read the diagnostic and fix the instance rather than
   reporting a guessed URL. On success, the services stay in the background.
4. Verify the printed dashboard URL in a real browser before describing the demo
   as available. The launcher only checks `/api/health`, `/auth/login`, and the
   initial HTML response; `curl` or `fetch` does not load Vite's client modules
   or dependency pre-bundles. Use an existing local browser (headlessly when
   automated, leaving no browser installation behind), sign in with the selected
   credentials, navigate to the routes relevant to the task, and confirm the
   page renders with no uncaught errors, console errors, failed asset/module
   requests (including Vite `504 Outdated Optimize Dep`), or server/Vite errors
   in `.tmp/run-local-demo/services.log`. If cold start triggers Vite dependency
   re-optimization, wait for it to finish and confirm a clean load afterward.

Authentication is selected by the gateway runtime before startup: Node uses
empty `ADMIN_KEY` and therefore a blank username and password; workerd uses the
fixed `ADMIN_KEY` value `admin`. The launcher verifies the selected credentials
without probing alternatives. It stores state and logs under
`.tmp/run-local-demo/`, which is ignored by Git.

## Refresh after checkout changes

After `git pull`, `git merge`, branch updates, `pnpm install`, or Vite/server
configuration edits in the worktree, restart the demo (`stop`, then `up`). When
dependencies, workspace packages, or `web/app/vite.config.ts` changed — or when
Vite reports `Outdated Optimize Dep` — remove `web/app/node_modules/.vite` while
the demo is stopped before running `up`. Re-run the browser verification after
every restart before reporting the demo as accessible.

## Report while running

Before each work update, run:

```bash
pnpm --silent --filter @floway-dev/tools run local-demo status
```

If the instance is running, include its dashboard URL in that update. For
workerd, also include the complete admin key value, `admin`, in text. Continue
doing this for every update until the instance stops, including updates about
unrelated implementation work in the same task. Never replace the key with a
path, a redacted form, or an instruction to inspect a file.

Use the same command to detect an unexpectedly stopped process. Start it again
only when the task still needs a live instance.

## Stop and clean up

Stop the instance when the task ends, before handing off a completed task, or
after the pull request is merged:

```bash
pnpm --silent --filter @floway-dev/tools run local-demo stop
```

Run `stop` in a `finally`-style sequence even when verification fails. It
terminates only the process groups recorded in this worktree's state file,
waits for them to exit, and removes the run directory. Do not kill processes by
port or executable name, because those can belong to another checkout.

## Runtime details

- The default gateway command is
  `pnpm --filter @floway-dev/platform-node exec tsx entry.ts`, run from
  `platforms/node`. It serves the gateway on `127.0.0.1:8788` by default.
- The default web command is `pnpm --filter @floway-dev/web run dev`. Vite
  proxies gateway-owned paths to `FLOWAY_DEV_GATEWAY_ORIGIN` and listens on
  `FLOWAY_DEV_WEB_PORT`, defaulting to `5174`.
- The launcher allocates ports from the requested base and refuses occupied
  ports instead of attaching to an unknown process. Pass `--web-port` or
  `--gateway-port` when a specific pair is needed.
- The Node runtime uses a private SQLite database and files directory under
  the run directory. It sets `NODE_ENV=development` so empty `ADMIN_KEY` login
  is permitted. Do not use the demo launcher for production.
- `workerd` runs through `wrangler dev` with a generated local Wrangler config
  and `ADMIN_KEY=admin`. It is a local demo only; Cloudflare deployment belongs
  to `$deploy-to-cloudflare`.
