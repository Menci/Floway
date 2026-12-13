export const customWebZhHans = {
  kind: {
    label: '自定义',
    description: '兼容 OpenAI 或 Anthropic 的端点',
  },
  editor: {
    fields: {
      fetchModels: '从上游获取模型列表',
      fetchModelsAuthStyle: '模型列表认证方式',
      catalogPath: '模型目录路径',
      defaultEndpoints: '默认 LLM API',
      pathOverrides: '路径覆盖',
      openaiResponsesRetention: 'OpenAI Responses 保留时长',
    },
    auth: {
      bearer: 'Bearer Auth',
    },
    pathOverridesHint: '留空时使用对应的默认 /v1 路径。',
    openaiResponsesRetentionHint: '上游为 `previous_response_id` 续接保留已存储 OpenAI Responses 响应的时长。若上游不保留响应，请保持不启用。',
    openaiResponsesRetentionOff: '不启用',
    headers: {
      title: '上游请求标头',
      description: '每条规则决定一个标头发往此上游时的取值。透传会转发客户端的值，也只有透传需要客户端发送该标头；空值或自定义值会写入每一个请求。',
      key: '标头名称',
      value: '处理方式或覆盖值',
      row: '标头规则 {{number, number}}',
      keyForRow: '规则 {{number, number}} 的标头名称',
      valueForRow: '规则 {{number, number}} 的处理方式或覆盖值',
      remove: '删除标头规则 {{number, number}}',
      passthrough: '（透传）',
      empty: '（空值）',
      validation: {
        invalidName: '请输入有效的 HTTP 标头名称。',
        duplicatePassthrough: '同一个标头名称只能透传一次。',
        anthropicMessagesOwned: '此标头由 Anthropic Messages 协议管理。',
        transportOwned: '此标头由 Floway 的 HTTP 传输层管理。',
        invalidValue: '请输入不含控制字符的有效 HTTP 标头值。',
      },
    },
  },
} as const;
