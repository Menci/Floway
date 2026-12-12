import { azureKindLocaleEn, azureModelsEditorLocaleEn } from '@floway-dev/upstream-azure-web/locales/en';
import { chatgptEditorLocaleEn, chatgptKindLocaleEn, chatgptSignalsLocaleEn } from '@floway-dev/upstream-chatgpt-web/locales/en';
import { claudeCodeEditorLocaleEn, claudeCodeKindLocaleEn, claudeCodeUsageRefreshRequirementEn } from '@floway-dev/upstream-claude-code-web/locales/en';
import {
  copilotEditorLocaleEn,
  copilotKindLocaleEn,
  copilotMonitoringSeriesLocaleEn,
  copilotSummaryLocaleEn,
  copilotValidationLocaleEn,
} from '@floway-dev/upstream-copilot-web/locales/en';
import {
  customEditorAuthLocaleEn,
  customEditorFieldsLocaleEn,
  customEditorHeadersLocaleEn,
  customKindLocaleEn,
  customPathOverridesHintEn,
} from '@floway-dev/upstream-custom-web/locales/en';
import { kimiCodeEditorLocaleEn, kimiCodeKindLocaleEn } from '@floway-dev/upstream-kimi-code-web/locales/en';
import {
  ollamaEditorLocaleEn,
  ollamaKindLocaleEn,
  ollamaSummaryLocaleEn,
  ollamaUsageRefreshRequirementEn,
} from '@floway-dev/upstream-ollama-web/locales/en';
import { vertexEditorLocaleEn, vertexKindLocaleEn, vertexModelsEditorLocaleEn } from '@floway-dev/upstream-vertex-web/locales/en';
import {
  upstreamWebEditorEn,
  upstreamWebSignalsEn,
  upstreamWebSummaryEn,
} from '@floway-dev/upstream-web/locales/en';

export const upstreamKindsLocaleEn = {
  custom: customKindLocaleEn,
  azure: azureKindLocaleEn,
  vertex: vertexKindLocaleEn,
  copilot: copilotKindLocaleEn,
  chatgpt: chatgptKindLocaleEn,
  'claude-code': claudeCodeKindLocaleEn,
  'kimi-code': kimiCodeKindLocaleEn,
  ollama: ollamaKindLocaleEn,
} as const;

export const upstreamSignalsLocaleEn = {
  ...upstreamWebSignalsEn,
  ...chatgptSignalsLocaleEn,
} as const;

export const upstreamSummaryLocaleEn = {
  ...ollamaSummaryLocaleEn,
  ...copilotSummaryLocaleEn,
  ...upstreamWebSummaryEn,
} as const;

export const upstreamEditorFieldsLocaleEn = {
  ...upstreamWebEditorEn.fields,
  ...customEditorFieldsLocaleEn,
} as const;

export const upstreamEditorActionsLocaleEn = upstreamWebEditorEn.actions;
export const upstreamEditorReadyToSaveLocaleEn = upstreamWebEditorEn.readyToSave;
export const upstreamEditorOAuthLocaleEn = upstreamWebEditorEn.oauth;
export const upstreamEditorQuotaUsedPercentEn = upstreamWebEditorEn.quotaUsedPercent;
export const upstreamEditorQuotaRemainingPercentEn = upstreamWebEditorEn.quotaRemainingPercent;
export const upstreamEditorPathOverridesHintEn = customPathOverridesHintEn;
export const upstreamEditorAuthLocaleEn = customEditorAuthLocaleEn;
export const upstreamEditorHeadersLocaleEn = customEditorHeadersLocaleEn;

export const upstreamEditorValidationLocaleEn = {
  ...copilotValidationLocaleEn,
  ...upstreamWebEditorEn.validation,
} as const;

export const upstreamEditorUsageRefreshRequirementsEn = {
  claudeCodeRequirement: claudeCodeUsageRefreshRequirementEn,
  ollamaRequirement: ollamaUsageRefreshRequirementEn,
} as const;

export const upstreamEditorVendorSectionsEn = {
  copilot: copilotEditorLocaleEn,
  chatgpt: chatgptEditorLocaleEn,
  claudeCode: claudeCodeEditorLocaleEn,
  vertex: vertexEditorLocaleEn,
  kimiCode: kimiCodeEditorLocaleEn,
  ollama: ollamaEditorLocaleEn,
} as const;

export const upstreamModelsEditorLocaleEn = {
  ...azureModelsEditorLocaleEn,
  ...vertexModelsEditorLocaleEn,
} as const;

export const upstreamMonitoringSeriesLocaleEn = {
  copilot: copilotMonitoringSeriesLocaleEn,
} as const;
