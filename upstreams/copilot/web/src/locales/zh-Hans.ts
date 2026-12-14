export const copilotWebZhHans = {
  kind: {
    label: 'Copilot',
    description: 'GitHub Copilot 账号',
  },
  summary: 'GitHub Copilot 账号',
  validation: '请先完成 GitHub 设备授权。',
  editor: {
    quota: {
      title: '额度',
      load: '加载',
      refresh: '刷新',
      amount: '{{amount}} / {{entitlement}}',
      remainingPercent: '剩余 {{percent, number}}%',
      unlimited: '无限制',
      unavailable: '当前套餐不含此项',
      resets: '{{date}} 重置',
      observed: '更新于 {{time}}',
      empty: '暂无额度数据。该上游处理首个请求后会自动记录，也可以点击刷新立即获取。',
    },
    githubHost: 'GitHub 主机',
    githubHostHint: '若使用 GHE.com 账号，请输入主机名，例如 octocorp.ghe.com。',
    connect: '连接 GitHub',
    deviceCode: '设备码',
    waiting: '正在等待授权…',
  },
  monitoringSeries: {
    premiumInteractions: {
      allowance: '额度',
      remaining: '余量',
      usage: '用量',
    },
    chat: {
      allowance: '对话额度',
      remaining: '对话余量',
      usage: '对话用量',
    },
    completions: {
      allowance: '补全额度',
      remaining: '补全余量',
      usage: '补全用量',
    },
    other: {
      allowance: '{{name}} 额度',
      remaining: '{{name}} 余量',
      usage: '{{name}} 用量',
    },
  },
} as const;
