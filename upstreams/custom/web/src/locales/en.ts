export const customWebEn = {
  defaultName: 'Custom upstream',
  kind: {
    label: 'Custom',
    description: 'OpenAI- or Anthropic-compatible endpoint',
  },
  editor: {
    fields: {
      fetchModels: 'Fetch upstream models',
      fetchModelsAuthStyle: 'Model catalog authentication',
      catalogPath: 'Catalog path',
      defaultEndpoints: 'Default generation endpoints',
      pathOverrides: 'Path overrides',
      openaiResponsesRetention: 'OpenAI Responses retention',
      openaiResponsesWebSocket: 'OpenAI Responses WebSocket',
    },
    auth: {
      bearer: 'Bearer Auth',
    },
    pathOverridesHint: 'Leave an entry blank to use its default /v1 path.',
    openaiResponsesRetentionHint: 'How long this upstream keeps OpenAI Responses for `previous_response_id` chaining. Leave disabled if the upstream does not retain responses.',
    openaiResponsesRetentionOff: 'Disabled',
    openaiResponsesWebSocketHint: 'Use WebSocket mode when forwarding OpenAI Responses WebSocket turns to this upstream. Enable only if the upstream supports OpenAI Responses over WebSocket.',
    headers: {
      title: 'Upstream request headers',
      description: 'Controls how each header is sent to this upstream. Passthrough keeps the client’s value; an empty or custom value is sent on every request.',
      key: 'Header name',
      value: 'Behavior or value',
      row: 'Header rule {{number, number}}',
      keyForRow: 'Header name for rule {{number, number}}',
      valueForRow: 'Behavior or value for rule {{number, number}}',
      remove: 'Remove header rule {{number, number}}',
      passthrough: '(passthrough)',
      empty: '(empty)',
      validation: {
        invalidName: 'Enter a valid HTTP header name.',
        duplicatePassthrough: 'A header name can pass the client value through only once.',
        anthropicMessagesOwned: 'Reserved by Anthropic Messages.',
        transportOwned: 'Reserved by Floway.',
        invalidValue: 'Enter a valid HTTP header value without control characters.',
      },
    },
  },
} as const;
