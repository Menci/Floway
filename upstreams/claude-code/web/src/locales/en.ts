export const claudeCodeKindLocaleEn = {
  label: 'Claude Code',
  description: 'Claude Pro, Max, or Team subscription',
} as const;

export const claudeCodeUsageRefreshRequirementEn = 'Requires OAuth sign-in.' as const;

export const claudeCodeEditorLocaleEn = {
  setupToken: 'Setup token',
  setupTokenHint: 'Long-lived inference-only credential; it cannot mint API keys and cannot be refreshed.',
  noEmailScope: 'no email scope',
  noEmailScopeHint: 'The OAuth token does not carry the user:profile scope.',
  uuidMismatch: 'No saved credential matches account {{accountUuid}}. Re-import the credential to reconnect.',
  windows: 'Rate-limit windows',
  noSnapshot: 'No quota observed yet. One arrives with the first request this upstream serves, or refresh to fetch one now.',
  refreshQuota: 'Refresh quota',
  window: {
    fiveHour: '5-hour window',
    sevenDay: '7-day window',
    sevenDaySonnet: '7-day Sonnet',
  },
  windowStatus: {
    allowed_warning: 'Approaching limit',
    rejected: 'Rate-limited',
  },
  observed: 'Observed {{time}}',
  resetsAt: 'Resets at {{time}}',
  overageAllowed: 'Overage allowed',
  disabledReason: 'Overage disabled: {{reason}}',
  fallbackUnavailable: 'Fallback unavailable',
  rawRateLimit: 'Raw rate-limit fields ({{count, number}})',
  rawUsage: 'Raw usage fields ({{count, number}})',
  stateUpdated: 'Credential updated {{time}}',
  tokenExpires: 'Access token expires {{time}}',
  status: {
    heavy: 'Heavy usage ({{percent, number}}%)',
    exhausted: 'Plan window exhausted - wait for reset',
    'session-terminated': 'Session terminated - re-import to recover',
    'refresh-failed': 'Refresh failed - re-import to recover',
    'uuid-mismatch': 'Credential missing',
  },
} as const;
