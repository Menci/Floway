import { azureKindLocaleZhHans, azureModelsEditorLocaleZhHans } from '@floway-dev/upstream-azure-web/locales/zh-Hans';
import { chatgptEditorLocaleZhHans, chatgptKindLocaleZhHans, chatgptSignalsLocaleZhHans } from '@floway-dev/upstream-chatgpt-web/locales/zh-Hans';
import { claudeCodeEditorLocaleZhHans, claudeCodeKindLocaleZhHans, claudeCodeUsageRefreshRequirementZhHans } from '@floway-dev/upstream-claude-code-web/locales/zh-Hans';
import {
  copilotEditorLocaleZhHans,
  copilotKindLocaleZhHans,
  copilotMonitoringSeriesLocaleZhHans,
  copilotSummaryLocaleZhHans,
  copilotValidationLocaleZhHans,
} from '@floway-dev/upstream-copilot-web/locales/zh-Hans';
import {
  customEditorAuthLocaleZhHans,
  customEditorFieldsLocaleZhHans,
  customEditorHeadersLocaleZhHans,
  customKindLocaleZhHans,
  customPathOverridesHintZhHans,
} from '@floway-dev/upstream-custom-web/locales/zh-Hans';
import { kimiCodeEditorLocaleZhHans, kimiCodeKindLocaleZhHans } from '@floway-dev/upstream-kimi-code-web/locales/zh-Hans';
import {
  ollamaEditorLocaleZhHans,
  ollamaKindLocaleZhHans,
  ollamaSummaryLocaleZhHans,
  ollamaUsageRefreshRequirementZhHans,
} from '@floway-dev/upstream-ollama-web/locales/zh-Hans';
import { vertexEditorLocaleZhHans, vertexKindLocaleZhHans, vertexModelsEditorLocaleZhHans } from '@floway-dev/upstream-vertex-web/locales/zh-Hans';
import {
  upstreamWebEditorZhHans,
  upstreamWebSignalsZhHans,
  upstreamWebSummaryZhHans,
} from '@floway-dev/upstream-web/locales/zh-Hans';

export const upstreamKindsLocaleZhHans = {
  custom: customKindLocaleZhHans,
  azure: azureKindLocaleZhHans,
  vertex: vertexKindLocaleZhHans,
  copilot: copilotKindLocaleZhHans,
  chatgpt: chatgptKindLocaleZhHans,
  'claude-code': claudeCodeKindLocaleZhHans,
  'kimi-code': kimiCodeKindLocaleZhHans,
  ollama: ollamaKindLocaleZhHans,
} as const;

export const upstreamSignalsLocaleZhHans = {
  ...upstreamWebSignalsZhHans,
  ...chatgptSignalsLocaleZhHans,
} as const;

export const upstreamSummaryLocaleZhHans = {
  ...ollamaSummaryLocaleZhHans,
  ...copilotSummaryLocaleZhHans,
  ...upstreamWebSummaryZhHans,
} as const;

export const upstreamEditorFieldsLocaleZhHans = {
  ...upstreamWebEditorZhHans.fields,
  ...customEditorFieldsLocaleZhHans,
} as const;

export const upstreamEditorActionsLocaleZhHans = upstreamWebEditorZhHans.actions;
export const upstreamEditorReadyToSaveLocaleZhHans = upstreamWebEditorZhHans.readyToSave;
export const upstreamEditorOAuthLocaleZhHans = upstreamWebEditorZhHans.oauth;
export const upstreamEditorQuotaUsedPercentZhHans = upstreamWebEditorZhHans.quotaUsedPercent;
export const upstreamEditorQuotaRemainingPercentZhHans = upstreamWebEditorZhHans.quotaRemainingPercent;
export const upstreamEditorPathOverridesHintZhHans = customPathOverridesHintZhHans;
export const upstreamEditorAuthLocaleZhHans = customEditorAuthLocaleZhHans;
export const upstreamEditorHeadersLocaleZhHans = customEditorHeadersLocaleZhHans;

export const upstreamEditorValidationLocaleZhHans = {
  ...copilotValidationLocaleZhHans,
  ...upstreamWebEditorZhHans.validation,
} as const;

export const upstreamEditorUsageRefreshRequirementsZhHans = {
  claudeCodeRequirement: claudeCodeUsageRefreshRequirementZhHans,
  ollamaRequirement: ollamaUsageRefreshRequirementZhHans,
} as const;

export const upstreamEditorVendorSectionsZhHans = {
  copilot: copilotEditorLocaleZhHans,
  chatgpt: chatgptEditorLocaleZhHans,
  claudeCode: claudeCodeEditorLocaleZhHans,
  vertex: vertexEditorLocaleZhHans,
  kimiCode: kimiCodeEditorLocaleZhHans,
  ollama: ollamaEditorLocaleZhHans,
} as const;

export const upstreamModelsEditorLocaleZhHans = {
  ...azureModelsEditorLocaleZhHans,
  ...vertexModelsEditorLocaleZhHans,
} as const;

export const upstreamMonitoringSeriesLocaleZhHans = {
  copilot: copilotMonitoringSeriesLocaleZhHans,
} as const;
