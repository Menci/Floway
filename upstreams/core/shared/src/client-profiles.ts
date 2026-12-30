import type { UpstreamOptionOverrides } from './options.ts';

// The shared wire profile is opt-in for third-party relays that enforce Claude Code's client shape.
// https://github.com/Wei-Shaw/sub2api/blob/4a5665da5b2c6b83c4597844ea6e573746c821b1/backend/internal/service/gateway_service.go#L421-L444
export const CLIENT_PROFILES = ['claude-code'] as const;
export type ClientProfile = typeof CLIENT_PROFILES[number];

export const isClientProfile = (value: unknown): value is ClientProfile =>
  typeof value === 'string' && CLIENT_PROFILES.some(profile => profile === value);

export const CLAUDE_CODE_CLIENT_PROFILE_OPTIONS = {
  anthropicMessagesStripBillingAttribution: false,
  inlineSystem: 'rewrite-disallowed',
} as const satisfies UpstreamOptionOverrides;
