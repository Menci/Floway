export const kimiCodeWebZhHans = {
  kind: {
    label: 'Kimi Code',
    description: 'Kimi Code 订阅',
  },
  editor: {
    region: '区域',
    regions: {
      china: '中国',
      overseas: '海外',
    },
    usage: {
      title: '订阅额度',
      load: '加载',
      refresh: '刷新',
      window: {
        five_hour: '5 小时窗口',
        monthly: '每月窗口',
        weekly: '每周窗口',
      },
      resets: '{{time}} 重置',
      monthlyCodeShare: '其中 Kimi Code 已用共享月度额度的 {{percent, number}}%。',
      updated: '更新于 {{time}}',
      empty: '加载订阅用量，检查密钥和可用额度。',
      backgroundFailed: '最近一次后台刷新失败：{{message}}',
      accountFailed: '无法刷新账号信息：{{message}}',
    },
  },
} as const;
