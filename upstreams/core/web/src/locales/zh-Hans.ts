export const upstreamWebSignalsZhHans = {
  plan: '{{plan}}：',
  percent: '{{percent, number}}%',
  until: '至 {{date}}',
  remaining: '{{label}}：剩余{{percent, number}}%',
  used: '{{label}}：已用{{percent, number}}%',
  resets: '{{time}} 重置',
  observed: '观测于 {{time}}',
  window: {
    primary: '主窗口',
    secondary: '次窗口',
  },
  rateLimited: '限流',
  rateLimitedDetail: '该上游在 {{time}} 之前拒绝请求',
  costRange: '{{from}} 至 {{until}}，使用模型消耗的 Credit。',
  costRangeSelf: '{{from}} 至 {{until}}，本账号使用模型消耗的 Credit（含套餐和购买的 Credit）。',
} as const;

export const upstreamWebSummaryZhHans = {
  noAccount: '尚未连接账号',
} as const;

export const upstreamWebEditorZhHans = {
  readyToSave: {
    title: '可以保存了',
    description: '保存这个 {{kind}} 上游即可加载它的模型目录。',
  },
  actions: {
    showSecret: '显示 API 密钥',
    hideSecret: '隐藏 API 密钥',
  },
  fields: {
    baseUrl: 'Base URL',
    endpoint: 'Endpoint',
    apiKey: 'API 密钥',
  },
  quotaUsedPercent: '已用{{percent, number}}%',
  quotaRemainingPercent: '剩余{{percent, number}}%',
  oauth: {
    refresh: '刷新凭据',
    reimport: '重新导入凭据',
    import: '导入凭据',
    credentialJson: '凭据 JSON',
    importMethod: '凭据导入方式',
    preparing: '正在准备授权…',
    openAuthorize: '打开授权页面',
    copy: '复制授权链接',
    callback: '重定向后的回调 URL 或代码',
    unrecognized: '无法识别该授权流程，请重新开始。',
  },
  validation: {
    credential: '请先导入凭据。',
  },
} as const;

export const upstreamWebLocaleZhHans = {
  upstreams: {
    signals: upstreamWebSignalsZhHans,
    summary: upstreamWebSummaryZhHans,
    editor: upstreamWebEditorZhHans,
  },
} as const;
