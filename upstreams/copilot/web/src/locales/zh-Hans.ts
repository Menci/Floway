export const copilotKindLocaleZhHans = {
  label: 'Copilot',
  description: 'GitHub Copilot 账号',
} as const;

export const copilotSummaryLocaleZhHans = {
  copilot: 'GitHub Copilot 账号',
} as const;

export const copilotValidationLocaleZhHans = {
  copilot: '请先完成 GitHub 设备授权。',
} as const;

export const copilotEditorLocaleZhHans = {
  quota: {
    title: '额度',
    load: '加载',
    refresh: '刷新',
    amount: '{{amount}} / {{entitlement}}',
    remainingPercent: '剩余{{percent, number}}%',
    unlimited: '无限制',
    unavailable: '当前套餐不含此项',
    resets: '{{date}} 重置',
    observed: '观测于 {{time}}',
    empty: '尚无余额观测。此上游服务的第一个请求会带来一份，也可以点击刷新立即获取。',
  },
  githubHost: 'GitHub 主机',
  githubHostHint: '若使用 GHE.com 账号，请输入主机名，例如 octocorp.ghe.com。',
  connect: '连接 GitHub',
  deviceCode: '设备代码',
  waiting: '正在等待授权…',
} as const;

export const copilotMonitoringSeriesLocaleZhHans = {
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
} as const;
