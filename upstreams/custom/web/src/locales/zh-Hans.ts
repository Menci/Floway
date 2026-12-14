export const customWebZhHans = {
  defaultName: '自定义上游',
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
    openaiResponsesRetentionHint: '此上游为 `previous_response_id` 续接保留响应的时长。若上游不支持保留响应，请保持禁用。',
    openaiResponsesRetentionOff: '禁用',
    headers: {
      title: '上游请求头',
      description: '每条规则控制一个请求头如何发往此上游。透传会原样转发客户端发送的值；设为（空值）或填写固定值时，会写入每个请求。',
      key: '请求头名称',
      value: '处理方式或固定值',
      row: '请求头规则 {{number, number}}',
      keyForRow: '规则 {{number, number}} 的请求头名称',
      valueForRow: '规则 {{number, number}} 的处理方式或固定值',
      remove: '删除请求头规则 {{number, number}}',
      passthrough: '（透传）',
      empty: '（空值）',
      validation: {
        invalidName: '请输入有效的 HTTP 请求头名称。',
        duplicatePassthrough: '同一个请求头名称只能透传一次。',
        anthropicMessagesOwned: '此请求头由 Anthropic Messages 协议管理。',
        transportOwned: '此请求头由 Floway 的 HTTP 传输层管理。',
        invalidValue: '请输入不含控制字符的有效 HTTP 请求头值。',
      },
    },
  },
} as const;
