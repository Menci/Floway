export const kimiCodeKindLocaleEn = {
  label: 'Kimi Code',
  description: 'Kimi Code subscription',
} as const;

export const kimiCodeEditorLocaleEn = {
  region: 'Region',
  regions: {
    china: 'China',
    overseas: 'Overseas',
  },
  usage: {
    title: 'Subscription allowance',
    load: 'Load',
    refresh: 'Refresh',
    window: {
      five_hour: '5-hour window',
      monthly: 'Monthly window',
      weekly: 'Weekly window',
    },
    resets: 'Resets {{time}}',
    monthlyCodeShare: 'Kimi Code uses {{percent, number}}% of the shared monthly allowance.',
    updated: 'Updated {{time}}',
    empty: 'Load subscription usage to check the key and available allowance.',
    backgroundFailed: 'The last background refresh failed: {{message}}',
    accountFailed: 'Could not refresh account details: {{message}}',
  },
} as const;
