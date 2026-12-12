export const copilotKindLocaleEn = {
  label: 'Copilot',
  description: 'GitHub Copilot account',
} as const;

export const copilotSummaryLocaleEn = {
  copilot: 'GitHub Copilot account',
} as const;

export const copilotValidationLocaleEn = {
  copilot: 'Complete GitHub device authorization before saving.',
} as const;

export const copilotEditorLocaleEn = {
  quota: {
    title: 'Quota',
    load: 'Load',
    refresh: 'Refresh',
    amount: '{{amount}} / {{entitlement}}',
    remainingPercent: '{{percent, number}}% remaining',
    unlimited: 'Unlimited',
    unavailable: 'Not included in this plan',
    resets: 'Resets on {{date}}',
    observed: 'Observed {{time}}',
    empty: 'No quota observed yet. One arrives with the first request this upstream serves, or refresh to fetch one now.',
  },
  githubHost: 'GitHub host',
  githubHostHint: 'For a GHE.com account, enter your hostname, such as octocorp.ghe.com.',
  connect: 'Connect GitHub',
  deviceCode: 'Device code',
  waiting: 'Waiting for authorization…',
} as const;

export const copilotMonitoringSeriesLocaleEn = {
  premiumInteractions: {
    allowance: 'Allowance',
    remaining: 'Remaining',
    usage: 'Usage',
  },
  chat: {
    allowance: 'Chat allowance',
    remaining: 'Chat remaining',
    usage: 'Chat usage',
  },
  completions: {
    allowance: 'Completions allowance',
    remaining: 'Completions remaining',
    usage: 'Completions usage',
  },
  other: {
    allowance: '{{name}} allowance',
    remaining: '{{name}} remaining',
    usage: '{{name}} usage',
  },
} as const;
