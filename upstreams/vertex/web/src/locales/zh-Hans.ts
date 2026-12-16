export const vertexWebZhHans = {
  kind: {
    label: 'Vertex AI',
    description: 'Google Cloud Vertex AI',
  },
  editor: {
    projectId: '项目 ID',
    projectIdHint: '用于 Vertex 请求的 Google Cloud 项目；用户凭据未指定 `quota_project_id` 时也用作配额项目。留空则使用凭据中的默认项目。',
    location: '位置',
    locationHint: '`global`、`us` 或 `eu` 多区域，或 `us-east5` 等单个区域。',
    credentials: '应用默认凭据',
    credentialsHint: '粘贴 `application_default_credentials.json` 的内容。`gcloud auth application-default login` 会将其写入 `~/.config/gcloud`（Linux 和 macOS）或 `%APPDATA%\\gcloud`（Windows）。也可以使用服务账号密钥文件。',
    loadFile: '从文件加载',
    showCredentials: '显示凭据',
    hideCredentials: '隐藏凭据',
  },
  modelsEditor: {
    vertexModelIdInvalid: '请输入模型 ID 或 `publisher/model` 格式。',
    vertexModelKinds: 'Vertex AI 仅支持对话与 Decision 模型。',
    vertexEndpointsInvalid: 'Vertex AI 仅支持 OpenAI Chat Completions、Anthropic Messages、Gemini GenerateContent 与 Decisions。',
    vertexDecisionModelId: 'Decision 模型需要不带前缀的模型 ID。',
    vertexDecisionEndpoints: '只有 Decision 模型能声明 decision 端点，且只能声明这一个端点。',
    vertexDecisionTargetUnexpected: 'Vertex AI 会自动推导 Decision 方言，模型不能配置 Decision 目标。',
    vertexAnthropicPublisher: 'Vertex AI 上的 Anthropic Messages 需要模型 ID 或 `anthropic/` 前缀。',
  },
} as const;
