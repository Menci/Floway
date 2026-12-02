import type { FlagOverrides } from '../flags.ts';

// Preset client profiles an upstream can emulate when talking to relay
// services or pools that enforce a specific first-party client wire shape
// (headers, system blocks, metadata). Extending this list adds a new preset
// without introducing scattered per-knob flags.
export const CLIENT_PROFILES = ['claude-code'] as const;

export type ClientProfile = (typeof CLIENT_PROFILES)[number];

const KNOWN_CLIENT_PROFILES: ReadonlySet<string> = new Set(CLIENT_PROFILES);

export const isClientProfile = (value: string): value is ClientProfile => KNOWN_CLIENT_PROFILES.has(value);

// Flag default overrides layered above a provider's base defaults when a
// client profile is active. Operator upstream overrides and per-model
// overrides still sit above this layer and can opt back out.
export const CLIENT_PROFILE_DEFAULT_FLAGS: Readonly<Record<ClientProfile, FlagOverrides>> = {
  'claude-code': {
    // Keep Claude Code's `x-anthropic-billing-header` and `claude-code-*` beta
    // intact so real CC requests pass through unmodified and relays enforcing
    // CC billing markers accept them.
    'strip-billing-attribution': false,
    // `mid-conversation-system-2026-04-07` is part of the Claude Code beta
    // surface; rewrite out-of-position content-bearing system turns so the
    // upstream's turn-boundary rules stay satisfied.
    'rewrite-disallowed-mid-conv-system-to-user': true,
  },
};
