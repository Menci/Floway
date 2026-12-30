# Repository Agent Guide

## Requirements

| Scope | Requirement | Enforcement |
|---|---|---|
| Index inventory | Keep `Index` as the complete sorted inventory of CI workflows and actions, skills, and workspace package categories with a short responsibility overview. | Repository review |
| Task scope | Derive every action from the user's request and preserve unrelated working-tree state. | Final diff review |
| Questions | Answer requested questions from read-only evidence. | Final diff review |
| Findings | Reproduce the reported scenario and validate third-party findings against primary sources before acting. | Investigation evidence |
| Instruments | Establish that every verifier ran, observed the relevant property, and reached the state it claims to force. | Verification output |
| Tool edits | Read generated, autofixed, codemodded, and bulk-edited diffs against the resulting files. | Final diff review |
| Fix design | Restore the requested behavior and make the defect class structurally unable to recur. | Tests and final diff review |
| Replacement work | Preserve the replaced surface's behavior unless the user explicitly removes it. | Tests and compatibility review |
| Iterative fixes | Rebuild a degrading fix from the requirement after three unsuccessful patch iterations. | Final diff review |
| Error behavior | Propagate failures with their original error or error chain and expose invalid state through tests, startup, or request failure. | Tests and runtime boundaries |
| `main` delivery | Require the human's explicit permission for the exact commit before pushing it to `main`; apply each permission to the current local state only. | Human gate |
| `main` history | Keep `main` linear through fast-forward, rebase, or squash; preserve PR references in squash commits. | Git history review |
| Force push | Use `--force-with-lease` against the known remote commit and obtain renewed authority after a lease failure. | Git command and human gate |
| Worktree selection | When `.worktrees` exists, make every change in a linked worktree under `.worktrees/` created from freshly fetched `origin/main` unless the request names another base; when it is absent, use a worktree only when the request explicitly asks for one. | Worktree path and final diff review |
| Work branches | Commit every worktree change immediately, push commits promptly, and merge `main` into the branch when updating it. | Git status and history |
| Commit identity | Use the repository's default Git identity, preserve author and committer metadata during rewrites, and omit AI co-author trailers. | Commit review |
| Pull request creation | Create or modify a Pull Request when the user's request includes Pull Request work. | Human request |
| Pull request merge | Require the human's explicit permission for the exact Pull Request before merging it. | Human gate |
| Stacked Pull Requests | Keep dependent Pull Requests draft and targeted at their predecessor; retarget and publish each one when all dependencies reach `main`. | Pull Request state |
| `CHANGELOG.md` | Apply only the exact content the human requests and otherwise leave the file untouched. | Human request and final diff review |
| Completion | Run and read every relevant verification selected for the task before claiming completion. | Verification output |
| Local verification | Name the test files and lint targets under change and select their owning TypeScript projects; every Vitest and Oxlint config refuses a run that names none, unless it is the GitHub-hosted runner that runs `verify.yaml`. Never reach tests through a glob: the test tree carries traps that share no filename, marker, or assertion, so no single pattern removes more than one, and a run whose arguments list a trap beside real tests is refused. | Refused commands and final diff |
| Verification ownership | Put repository-wide lint, typecheck, tests, generated-output checks, and builds directly in `verify.yaml`; expose local commands only when their scope is intrinsic or caller-supplied. | Package scripts and CI workflow review |
| Test placement | Place package tests and test-only support under `__tests__/` mirroring production directories; keep `@floway-dev/test-utils` in its owning production location. | Vitest configs and repository review |
| Generated files | Give every checked-in generator output a `.generated.` filename infix and keep generated and vendored attributes aligned. | `.gitattributes` and drift checks |
| Current concepts | Keep code, comments, tests, and documentation expressed in the current architecture; preserve historical names only in migrations. | Repository search and final diff review |
| Product name | Write **Floway** in prose, comments, test names, assertions, and logs; use lowercase `floway` only in established technical contracts. | Repository review |
| Gateway behavior | Preserve upstream status and headers by default, keeping JSON error bodies as JSON and wrapping non-JSON error bodies in the client protocol's JSON error envelope with original text preserved, and surface internal failures with stack traces. | Data-plane tests |
| Stream closures | Capture only the scalar values required during streaming inside `createStream` and post-stream callbacks so request payloads stay eligible for GC after stage return. | Pipeline and streaming review |
| Pipeline architecture | Keep `defineSpace`, single-point `compile`, pure synchronous/resource Space slots, metering-only `outbound.dialStartedAt`, `scope.signal.aborted` cancellation, protocol-agnostic common stages, and static stage contracts aligned with `pipeline/*` rules in `tools/repo/src/eslint-pipeline.ts`. | Oxlint and `tools/repo/__tests__/eslint-pipeline_test.ts` |
| Plugin contributions | Validate every new plugin contribution point with a real-archive external demo E2E test built through `@floway-dev/plugin-sdk` and hot-path/memory benchmarks covering runtime dispatch and lifecycle overhead. | Plugin E2E tests and benchmark evidence |
| Upstream-owned values | Derive endpoint capability from metadata and operator configuration, forward open-string protocol values verbatim, and keep vendor knowledge inside the owning upstream package. | Protocol, translation, and upstream tests |
| Vendor constants | Attach a reference URL to every vendor constant and wire workaround. | Owning code review |
| Upstream research | Compare upstream quirks and generic adapter behavior across multiple LLM gateways. | Research evidence |
| Workspace dependencies | Keep foundation packages runtime-independent and preserve the dependency direction encoded by workspace manifests and Oxlint. | Package manifests, Oxlint, and typecheck |
| Multi-role domains | When a single domain splits across browser-safe shared code and runtime/server code (or additional roles), place it in a domain directory with role-named child packages (`shared/`, `runtime/`, etc.), matching `libs/proxy/{shared,runtime}`, `gateway/agent-setup/{shared,runtime}`, and `upstreams/<vendor>/{shared,runtime}`; never create flat `<domain>-config` or `<domain>-shared` sibling packages. | Workspace layout and repository review |
| Cross-package imports | Reach runtime code through declared package exports and keep platform-target apps isolated from one another. | Oxlint |
| Runtime composition | Keep deployment-specific implementations and entrypoints in `platforms/*` and portable contracts in `libs/platform`. | Package manifests and typecheck |
| Browser boundary | Keep browser-shared workspace packages free of server modules and Node builtins, and import `@floway-dev/gateway/app-type` and `@floway-dev/upstream-*-control-plane` only as types. | Oxlint and web build |
| Fluent boundary | Import Fluent values through `@floway-dev/web-winui`, place generic controls in `web/ui`, and keep domain imports outside those controls. | Oxlint and component tests |
| WinUI derivation | Read `web/app/AGENTS.md` before changing any file under `web/**`. Ground control tokens and motion (`web/winui`, `web/ui`) in `microsoft-ui-xaml` / `CommunityToolkit` permalinks, ground shell chrome and page layout (`web/app`) in Windows 11 Settings conventions, and enforce settings-row slot contracts through `floway/settings-row-contract`. | `web/app/AGENTS.md`, Oxlint, and UI review |
| UI delivery review | Before claiming any UI change complete, capture and visually inspect rendered screenshots from a running browser across affected states and viewports, verify zero post-load loading screens or empty-to-populated flashes across initial navigation and in-page state transitions, and run an independent read-only critic subagent (given the user's request, `git diff`, screenshots, and `web/app/AGENTS.md`) that challenges every added or modified UI element not explicitly requested with "Does this element strictly need to exist?" and rejects uncited WinUI departures, post-load flashes, or pixel misalignment. | Screenshots, browser flash check, and critic subagent output |
| Localization | Route user-visible strings through the typed i18n boundary and keep `en` and `zh-Hans` resources structurally equivalent. | Oxlint and locale tests |
| Cloudflare deployment | Load and follow `$deploy-to-cloudflare` whenever the user mentions a Cloudflare deployment. | `.agents/skills/deploy-to-cloudflare/SKILL.md` |

## Index

| Category | Entry | Overview |
|---|---|---|
| CI | `.github/actions/setup-workspace` | Installs the server image's Node.js release and locked dependencies. |
| CI | `.github/workflows/build.yaml` | Builds and publishes deployment images and the self-hosted Plugin SDK release. |
| CI | `.github/workflows/verify.yaml` | Validates every repository change. |
| Skill | `$backfill-usage-pricing` | Reprices recorded model usage. |
| Skill | `$deploy-to-cloudflare` | Deploys Floway to Cloudflare. |
| Skill | `$fetching-models-pricing` | Researches upstream model pricing. |
| Skill | `$probing-prod-upstream` | Probes production upstreams only when explicitly requested. |
| Skill | `$run-local-demo` | Starts, reports, and cleans up local demo instances. |
| Workspace | `gateway/*`, `gateway/*/*` | Domain-layered gateway packages (`access-control`, `agent-setup/{shared,runtime}`, `app`, `catalog`, `contracts`, `control-plane`, `data-plane`, `dial`, `dump`, `plugins/{shared,runtime}`, `repo`, `runtime`, `scheduled`, `web-search`). |
| Workspace | `libs/*`, `libs/*/*` | Runtime-independent foundation libraries (`http`, `json/{shared,runtime}`, `pipeline`, `platform`, `plugin-contracts`, `poly-hash`, `pricing`, `protocols`, `proxy/{shared,runtime}`, `test-utils`, `translate`). |
| Workspace | `platforms/*` | Deployment-target entrypoints (`cloudflare`, `node`). |
| Workspace | `tools/*` | Repository operation and verification tooling (`repo`) and the Floway plugin SDK (`plugin-sdk`). |
| Workspace | `upstreams/*/*` | Upstream contracts (`core/{shared,runtime,control-plane,web}`) and vendor integrations (`<vendor>/{shared,runtime,control-plane,web}`). |
| Workspace | `web/*` | Layered operator dashboard packages (`app`, `charts`, `i18n`, `lib`, `ui`, `ui-text-editor`, `winui`). |
