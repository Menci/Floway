export const vertexKindLocaleZhHans = {
  label: 'Vertex AI',
  description: 'Google Cloud Vertex AI',
} as const;

export const vertexEditorLocaleZhHans = {
  projectId: '项目 ID',
  projectIdHint: 'Vertex 请求所面向的 Google Cloud 项目；当用户凭据未指定 `quota_project_id` 时也作为回退配额项目。留空则使用凭据中指定的项目。',
  location: '位置',
  locationHint: '`global`、`us` 或 `eu` 多区域，或 `us-east5` 等单个区域。',
  credentials: '应用默认凭据',
  credentialsHint: '粘贴 `application_default_credentials.json` 的内容。`gcloud auth application-default login` 会将其写入 `~/.config/gcloud`（Linux 和 macOS）或 `%APPDATA%\\gcloud`（Windows）。也可以使用服务账号密钥文件。',
  loadFile: '从文件载入',
  showCredentials: '显示凭据',
  hideCredentials: '隐藏凭据',
} as const;

export const vertexModelsEditorLocaleZhHans = {
  vertexModelIdInvalid: '请输入裸模型 ID 或 `publisher/model` 格式。',
  vertexChatOnly: 'Vertex AI 仅支持对话（Chat）模型。',
  vertexEndpointsInvalid: 'Vertex AI 仅支持 OpenAI Chat Completions、Anthropic Messages 与 Gemini GenerateContent。',
  vertexAnthropicPublisher: 'Vertex AI 上的 Anthropic Messages 需要裸模型 ID 或 `anthropic/` 前缀。',
} as const;
