export const customKindLocaleEn = {
  label: 'Custom',
  description: 'OpenAI- or Anthropic-compatible endpoint',
} as const;

export const customEditorFieldsLocaleEn = {
  fetchModels: 'Fetch upstream models',
  fetchModelsAuthStyle: 'Model catalog authentication',
  catalogPath: 'Catalog path',
  defaultEndpoints: 'Default LLM endpoints',
  pathOverrides: 'Path overrides',
} as const;

export const customEditorAuthLocaleEn = {
  bearer: 'Bearer Auth',
} as const;

export const customPathOverridesHintEn = 'Leave an entry blank to use its default /v1 path.' as const;

export const customEditorHeadersLocaleEn = {
  title: 'Upstream request headers',
  description: 'Each rule decides what one header carries to this upstream. Passthrough forwards the client’s value and is the only behavior that needs the client to send the header; an empty or typed value is written on every request.',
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
    anthropicMessagesOwned: 'The Anthropic Messages protocol manages this header.',
    transportOwned: 'Floway’s HTTP transport manages this header.',
    invalidValue: 'Enter a valid HTTP header value without control characters.',
  },
} as const;
