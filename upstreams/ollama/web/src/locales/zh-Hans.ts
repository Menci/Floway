export const ollamaWebZhHans = {
  kind: {
    label: 'Ollama',
    description: 'ollama.com 或自托管服务',
  },
  summary: 'Ollama 端点',
  usageRefreshRequirement: '需要开启“获取账号余额”。',
  signals: {
    costRange: '{{from}} 至 {{until}}，使用模型消耗的 Credit。',
    costRangeSelf: '{{from}} 至 {{until}}，本账号使用模型消耗的 Credit（含套餐和购买的 Credit）。',
  },
  editor: {
    cloudUsage: '获取账号余额',
    cloudUsageHint: '在模型请求后更新账号余额和近期费用。需要配置 Ollama Cloud API 密钥。',
    usage: {
      recentUsage_one: '近 {{count, number}} 天费用',
      recentUsage_other: '近 {{count, number}} 天费用',
      usedCreditsHint: '{{from}} 至 {{until}}，本期已使用的订阅额度。团队订阅由全队共享。',
      allowance: '本期订阅额度 {{amount}}',
      resets: '{{time}} 重置',
      balance: {
        included: '订阅余额',
        purchased: '购买余额',
      },
      balanceHint: {
        included: '套餐余额，每月重置；使用模型时优先扣减。',
        purchased: '另外购买的余额；套餐额度用完后扣减。',
      },
      title: '余额',
      load: '加载',
      refresh: '刷新',
      remainingPercent: '剩余 {{percent, number}}%',
      window: {
        session: '5 小时窗口',
        weekly: '每周窗口',
      },
      observed: '更新于 {{time}}',
      empty: '暂无余额数据。该上游处理首个请求后会自动记录，也可以点击刷新立即获取。',
      backgroundFailed: '最近一次后台刷新失败：{{message}}',
    },
  },
} as const;
