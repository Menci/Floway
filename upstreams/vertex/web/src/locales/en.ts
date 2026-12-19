export const vertexWebEn = {
  kind: {
    label: 'Vertex AI',
    description: 'Google Cloud Vertex AI',
  },
  editor: {
    projectId: 'Project ID',
    projectIdHint: 'Google Cloud project used for Vertex requests, and fallback quota project when user credentials omit `quota_project_id`. Leave blank to use the project in the credentials.',
    location: 'Location',
    locationHint: '`global`, the `us` or `eu` multi-region, or a region such as `us-east5`.',
    credentials: 'Application Default Credentials',
    credentialsHint: 'Paste the contents of `application_default_credentials.json`. `gcloud auth application-default login` writes it to `~/.config/gcloud` on Linux and macOS and to `%APPDATA%\\gcloud` on Windows. A service account key file also works.',
    loadFile: 'Load from file',
    showCredentials: 'Show credentials',
    hideCredentials: 'Hide credentials',
  },
  modelsEditor: {
    vertexModelIdInvalid: 'Enter a bare model ID or `publisher/model`.',
    vertexModelKinds: 'Vertex AI supports only generation and decision models.',
    vertexEndpointsInvalid: 'Vertex AI supports only OpenAI Chat Completions, Anthropic Messages, Gemini GenerateContent, and Decisions.',
    vertexDecisionModelId: 'A decision model needs a bare model ID.',
    vertexDecisionEndpoints: 'Only a decision model declares the decision endpoint, and it declares that endpoint alone.',
    vertexDecisionTargetUnexpected: 'Vertex AI derives the decision dialect, so a model cannot carry a decision target.',
    vertexAnthropicPublisher: 'Anthropic Messages on Vertex AI requires a bare model ID or an `anthropic/` publisher prefix.',
  },
} as const;
