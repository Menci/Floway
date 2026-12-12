export const upstreamWebSignalsEn = {
  plan: '{{plan}}:',
  percent: '{{percent, number}}%',
  until: 'until {{date}}',
  remaining: '{{label}}: {{percent, number}}% remaining',
  used: '{{label}}: {{percent, number}}% used',
  resets: 'Resets {{time}}',
  observed: 'Observed {{time}}',
  window: {
    primary: 'Primary',
    secondary: 'Secondary',
  },
  rateLimited: 'Rate limited',
  rateLimitedDetail: 'This upstream is refusing requests until {{time}}',
  costRange: '{{from}} to {{until}}: credits consumed by model requests.',
  costRangeSelf: '{{from}} to {{until}}: credits this account consumed through model requests, including plan and purchased credits.',
} as const;

export const upstreamWebSummaryEn = {
  noAccount: 'No account connected',
} as const;

export const upstreamWebEditorEn = {
  readyToSave: {
    title: 'Ready to save',
    description: 'Save this {{kind}} upstream to load its model catalog.',
  },
  actions: {
    showSecret: 'Show API key',
    hideSecret: 'Hide API key',
  },
  fields: {
    baseUrl: 'Base URL',
    endpoint: 'Endpoint',
    apiKey: 'API key',
  },
  quotaUsedPercent: '{{percent, number}}% used',
  quotaRemainingPercent: '{{percent, number}}% remaining',
  oauth: {
    refresh: 'Refresh credential',
    reimport: 'Re-import credential',
    import: 'Import credential',
    credentialJson: 'Credential JSON',
    importMethod: 'Credential import method',
    preparing: 'Preparing authorization…',
    openAuthorize: 'Open authorization page',
    copy: 'Copy authorization URL',
    callback: 'Redirected callback URL or code',
    unrecognized: 'Authorization flow was not recognized. Restart the flow.',
  },
  validation: {
    credential: 'Import a credential before saving.',
  },
} as const;

export const upstreamWebLocaleEn = {
  upstreams: {
    signals: upstreamWebSignalsEn,
    summary: upstreamWebSummaryEn,
    editor: upstreamWebEditorEn,
  },
} as const;
