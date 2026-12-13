export const ollamaWebEn = {
  kind: {
    label: 'Ollama',
    description: 'ollama.com or self-hosted',
  },
  summary: 'Ollama endpoint',
  usageRefreshRequirement: 'Requires “Fetch account usage” to be enabled.',
  signals: {
    costRange: '{{from}} to {{until}}: credits consumed by model requests.',
    costRangeSelf: '{{from}} to {{until}}: credits this account consumed through model requests, including plan and purchased credits.',
  },
  editor: {
    cloudUsage: 'Fetch account usage',
    cloudUsageHint: 'Update account balances and period usage after model requests. Requires an Ollama Cloud API key.',
    usage: {
      recentUsage_one: 'Last {{count, number}} day usage',
      recentUsage_other: 'Last {{count, number}} days usage',
      usedCreditsHint: '{{from}} to {{until}}: plan credits used this period. Team subscriptions share these credits.',
      allowance: 'Period plan credits {{amount}}',
      resets: 'Resets {{time}}',
      balance: {
        included: 'Included balance',
        purchased: 'Purchased balance',
      },
      balanceHint: {
        included: 'Remaining plan credits. Reset monthly and used first for model requests.',
        purchased: 'Remaining purchased credits. Used after plan credits run out.',
      },
      title: 'Balance',
      load: 'Load',
      refresh: 'Refresh',
      remainingPercent: '{{percent, number}}% remaining',
      // Ollama states the session allowance resets every five hours and
      // the other weekly; the endpoint reports neither the length nor a
      // reset time. https://ollama.com/pricing
      window: {
        session: '5-hour window',
        weekly: 'Weekly window',
      },
      observed: 'Observed {{time}}',
      empty: 'No usage observed yet. One arrives with the first request this upstream serves, or refresh to fetch one now.',
      backgroundFailed: 'The last background refresh failed: {{message}}',
    },
  },
} as const;
