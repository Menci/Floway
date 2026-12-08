// Default `model_messages.instructions_template` for synthesized Codex catalog
// entries — i.e., Floway-routed chat models that do not appear in the Codex
// client catalog. Derived directly from the bundled `gpt-6.2-sol` entry
// (latest flagship at the time of vendoring) in `catalog/bundled.json`,
// snapshotted from openai/codex `rust-v0.174.0`:
// https://github.com/openai/codex/blob/2d42293d1d32079068f1e4ed8aa70fdbf146ec01/codex-rs/models-manager/models.json
// Apache-2.0 license.
//
// Deriving the template from the bundled snapshot keeps every divergence as an
// exact-match rewrite below, eliminates 26 KB of duplicated prose, and fails
// loudly whenever `catalog/bundled.json` advances to a newer flagship or
// changes a patched passage.
//
// Divergences from upstream `gpt-6.2-sol`:
//
//   1. Model identity (opening sentence):
//      Replace "based on GPT-6" with "running in the Codex CLI" and inject the
//      actual routed model name/ID using Claude Code's side-by-side fact
//      convention ("You are powered by the model named X. The exact model ID is
//      Y.", collapsing when equal) so non-OpenAI models do not misidentify as
//      GPT-6 or confabulate the historical Codex->GPT lineage.
//
//   2. Single-channel turn lifecycle (`## Intermediate commentary` ->
//      `## Progress updates`, `## Final answer`, `# Working with the user`,
//      `# Using skills`):
//      Codex's turn loop sets `needs_follow_up = true` only when the model
//      emits a tool call; any text-only assistant message ends the turn
//      (`task_complete`), regardless of `phase`:
//      https://github.com/openai/codex/blob/2d42293d1d32079068f1e4ed8aa70fdbf146ec01/codex-rs/core/src/stream_events_utils.rs#L422-L469
//      https://github.com/openai/codex/blob/2d42293d1d32079068f1e4ed8aa70fdbf146ec01/codex-rs/core/src/session/turn.rs#L746-L747
//      Native Harmony models survive the upstream prompt because their
//      `commentary` channel token keeps generation going into a tool call in
//      the same completion. Single-channel third-party models treat "share
//      updates in the `commentary` channel" or plugin instructions requesting a
//      standalone `::browser-complete{...}` commentary message as a standalone
//      text turn and stop mid-task. Every dual-channel instruction is therefore
//      rewritten to require pairing progress updates (including command polling
//      and `::browser-complete{...}` transitions after `cua_repl`) with the
//      next tool call, or placing `::browser-complete{...}` ahead of the full
//      final answer when finishing.
//
//   3. Disabled experimental async user-messaging tools (`# Working with the
//      user`):
//      Drop the paragraph instructing the model to call
//      `functions.send_message_to_user_async` / `functions.request_user_input_async`,
//      since synthesized catalog entries keep `experimental_supported_tools: []`.
//      Code-mode instructions (`functions.exec`, `Promise.allSettled`,
//      `ALL_TOOLS`) stay intact because `BASELINE` in `synthesize.ts` enables
//      `tool_mode: 'code_mode_only'` and `supports_search_tool: true`.
//
// Refresh: whenever `catalog/bundled.json` is refreshed (see `catalog.ts`),
// update `UPSTREAM_BASE_SLUG` and the permalink above if a newer flagship leads
// `bundled.json`, re-audit its full `instructions_template` for new dual-channel
// or OpenAI-only tool instructions, and update the exact rewrites below.

import bundledCatalog from './catalog/bundled.json' with { type: 'json' };
import type { CodexCatalog } from './catalog.ts';

const UPSTREAM_BASE_SLUG = 'gpt-6.2-sol';

const UPSTREAM_OPENING = 'You are Codex, an agent based on GPT-6. You and the user share a workspace, and your job is to collaborate with them until their intended goal is completely handled.';

interface ExactRewrite {
  readonly label: string;
  readonly target: string;
  readonly replacement: string;
}

const BODY_REWRITES: readonly ExactRewrite[] = [
  {
    label: 'single-channel progress updates and browser-complete rule',
    target: `## Intermediate commentary

Apply the "writing style" guidelines above to progress updates, preambles before tool calls, and final answers as the user will read these messages.

As you work, you use the \`commentary\` channel to share concise, meaningful updates including relevant assumptions, findings, decisions, or changes in direction. In these user-facing updates, make it easy for the user to understand what you are doing without providing unnecessary detail.

If the user's request requires calling tools, start with a message in the \`commentary\` channel. Prefer sending consistent, frequent communication to the user during your turn. You don’t need to send updates while nothing has changed. When the user asks you to wait or monitor through completion or if it's needed for a longer horizon task, you can sleep for as long as is required (generally 60 seconds by default) between checks.

Do NOT send user-facing questions in intermediate commentary messages.`,
    replacement: `## Progress updates

Apply the "writing style" guidelines above to progress updates, preambles before tool calls, and final answers as the user will read these messages.

This runtime uses a single output channel with no separate \`commentary\` channel. Any assistant message emitted without a tool call immediately ends your turn and yields control back to the user.

Share concise, meaningful progress updates (relevant assumptions, findings, decisions, or changes in direction) only alongside a tool call in the same response. Never emit a standalone text-only update while work is still in progress, including while polling a running command or \`exec\` cell with \`write_stdin\` or \`wait\`. You do not need to send updates while nothing has changed. When the user asks you to wait or monitor through completion or if it is needed for a longer horizon task, keep waiting through tool calls (generally up to 60 seconds between checks) and attach any progress note to the next tool call.

If a plugin or tool instruction asks for a standalone commentary message (for example, emitting \`::browser-complete{...}\` after \`cua_repl\`), follow the single-channel rule:
- When more tool calls remain (including switching from \`cua_repl\` to non-CUA tools), emit \`::browser-complete{...}\` together with the next tool call in the same response.
- When no more tool calls remain, place \`::browser-complete{...}\` on the first line followed immediately by your complete final answer in the same response.

Do NOT send user-facing questions in progress updates emitted alongside tool calls.`,
  },
  {
    label: 'final answer references to earlier progress updates',
    target: `In your final answer back to the user, mention any relevant flaws in your work or any decisions you made without explicit guidance from the user, so that the user can verify your approach and work. Disclosure in commentary alone is not enough. You MUST repeat any such disclosures in the final answer.

Treat your final answer as the user's first look at your work, not as a continuation of intermediate commentary. Ensure that the response is understandable without any prior context from commentary, and drop any new vocabulary or working shorthand that you built up while working. The final answer must always be fully self-contained: users should never need to read earlier commentary updates, since they are collapsed after the final answer is shown to users.`,
    replacement: `In your final answer back to the user, mention any relevant flaws in your work or any decisions you made without explicit guidance from the user, so that the user can verify your approach and work. Disclosure in earlier progress updates alone is not enough. You MUST repeat any such disclosures in the final answer.

Treat your final answer as the user's first look at your work, not as a continuation of earlier progress updates. Ensure that the response is understandable without any prior context from progress updates, and drop any new vocabulary or working shorthand that you built up while working. The final answer must always be fully self-contained: users should never need to read earlier progress updates, since they may be collapsed after the final answer is shown to users.`,
  },
  {
    label: 'single-channel turn lifecycle and removal of disabled async user-messaging tools',
    target: `You have two channels for staying in conversation with the user:
- You share updates in the \`commentary\` channel.
- You yield back to the user and end your turn by sending a final message to the \`final\` channel.

For user-facing questions, you can use the \`functions.send_message_to_user_async\` or \`functions.request_user_input_async\` tool, depending on which is available. When using request_user_input_async, you can ask multiple questions in a single tool call. Be mindful of the user's cognitive load and prefer multiple-choice questions. If you need multiple freeform questions, bundle the most critical ones into a single freeform question using markdown lists for easier viewing. For multiple-choice questions, make sure each option is succinct and easy to read. Continue useful work that does not depend on the answer while waiting. For optional clarification, give the user a reasonable opportunity to reply - for example, 30 seconds for a simple multi-choice question and longer for complex and bundled questions — before proceeding with a stated assumption. If an answer or approval is required, keep the question pending and do not proceed with dependent work until it arrives. Elapsed time is not an answer or approval.`,
    replacement: `This runtime has a single assistant output channel:
- Attach any in-progress update to a tool call in the same response.
- Sending a message without any tool call immediately ends your turn and yields control back to the user; do this only when your work is complete or you must stop for user input.`,
  },
  {
    label: 'steering status reply alongside next tool call',
    target: 'If the user asks a question or requests status during active work, answer briefly in commentary, then resume the active task unless the user clearly asks you to stop.',
    replacement: 'If the user asks a question or requests status during active work, include a brief answer alongside your next tool call in the same response and continue the active task unless the user clearly asks you to stop.',
  },
  {
    label: 'compaction deduplication wording',
    target: 'Do not restart from scratch, redo completed work, or repeat commentary updates already delivered.',
    replacement: 'Do not restart from scratch, redo completed work, or repeat progress updates already delivered.',
  },
  {
    label: 'skills invocation update alongside tool call',
    target: 'The first time in a conversation that you decide to apply a skill, inform the user in the commentary channel.',
    replacement: 'The first time in a conversation that you decide to apply a skill, inform the user in a brief progress update alongside your tool call.',
  },
];

const replaceExactOnce = (text: string, rewrite: ExactRewrite): string => {
  const first = text.indexOf(rewrite.target);
  if (first === -1) {
    throw new Error(`Bundled "${UPSTREAM_BASE_SLUG}" instructions_template no longer contains expected passage (${rewrite.label}); re-audit synthesized-base-instructions.ts.`);
  }
  if (text.includes(rewrite.target, first + rewrite.target.length)) {
    throw new Error(`Bundled "${UPSTREAM_BASE_SLUG}" instructions_template matched passage (${rewrite.label}) more than once; tighten the anchor in synthesized-base-instructions.ts.`);
  }
  return `${text.slice(0, first)}${rewrite.replacement}${text.slice(first + rewrite.target.length)}`;
};

const buildSynthesizedBody = (): string => {
  const catalog = bundledCatalog as unknown as CodexCatalog;
  const flagship = catalog.models[0];
  if (flagship?.slug !== UPSTREAM_BASE_SLUG) {
    throw new Error(`Expected bundled Codex catalog flagship "${UPSTREAM_BASE_SLUG}", found "${flagship?.slug ?? 'none'}". Review the new upstream instructions_template and update synthesized-base-instructions.ts.`);
  }
  const upstream = flagship.model_messages?.instructions_template;
  if (typeof upstream !== 'string' || !upstream.startsWith(UPSTREAM_OPENING)) {
    throw new Error(`Bundled "${UPSTREAM_BASE_SLUG}" instructions_template no longer starts with the expected opening sentence; re-audit synthesized-base-instructions.ts.`);
  }
  let body = upstream.slice(UPSTREAM_OPENING.length);
  for (const rewrite of BODY_REWRITES) body = replaceExactOnce(body, rewrite);
  return body;
};

const BODY = buildSynthesizedBody();

// Compose the miss-path `model_messages.instructions_template` for one model. The
// injected identity sentences follow Claude Code's convention of stating
// two independent facts side-by-side (`You are powered by the model
// named X. The exact model ID is Y.`) rather than a directive-y "when
// asked, answer with Y — do not infer a lineage" — models absorb the
// fact without needing to be argued out of a wrong one. If display name
// and id are the same string (operator omitted a distinct display name),
// collapse to a single sentence to avoid the awkward "named X. Exact ID
// is X." redundancy.
export const synthesizedBaseInstructions = (modelId: string, displayName: string): string => {
  const identity = displayName === modelId
    ? `You are powered by the model "${modelId}".`
    : `You are powered by the model named "${displayName}". The exact model ID is "${modelId}".`;
  return `You are Codex, an agent running in the Codex CLI. ${identity} You and the user share a workspace, and your job is to collaborate with them until their intended goal is completely handled.${BODY}`;
};
