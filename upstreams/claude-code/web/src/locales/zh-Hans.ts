export const claudeCodeKindLocaleZhHans = {
  label: 'Claude Code',
  description: 'Claude Pro、Max 或 Team 订阅',
} as const;

export const claudeCodeUsageRefreshRequirementZhHans = '需要使用 OAuth 登录。' as const;

export const claudeCodeEditorLocaleZhHans = {
  setupToken: 'Setup Token',
  setupTokenHint: '长期有效的仅推理凭据；无法签发 API 密钥，也无法刷新。',
  noEmailScope: '无邮箱授权',
  noEmailScopeHint: 'OAuth 令牌不含 user:profile 授权范围。',
  uuidMismatch: '未找到与账号 {{accountUuid}} 匹配的已保存凭据。请重新导入凭据以重新关联账号。',
  windows: '限流窗口',
  noSnapshot: '尚无余额观测。此上游服务的第一个请求会带来一份，也可以点击刷新立即获取。',
  refreshQuota: '刷新余额',
  window: {
    fiveHour: '5 小时窗口',
    sevenDay: '7 天窗口',
    sevenDaySonnet: '7 天 Sonnet',
  },
  windowStatus: {
    allowed_warning: '接近限额',
    rejected: '已限流',
  },
  observed: '观测于 {{time}}',
  resetsAt: '重置于 {{time}}',
  overageAllowed: '允许超额',
  disabledReason: '超额已禁用：{{reason}}',
  fallbackUnavailable: '无可用回退',
  rawRateLimit: '原始限流字段（{{count, number}}）',
  rawUsage: '原始余额字段（{{count, number}}）',
  stateUpdated: '凭据更新于 {{time}}',
  tokenExpires: '访问令牌过期于 {{time}}',
  status: {
    heavy: '余额偏低（已用 {{percent, number}}%）',
    exhausted: '套餐窗口已用尽，请等待重置',
    'session-terminated': '会话已终止，请重新导入以恢复',
    'refresh-failed': '刷新失败，请重新导入以恢复',
    'uuid-mismatch': '缺少凭据',
  },
} as const;
