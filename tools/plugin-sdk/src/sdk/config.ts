import { z } from 'zod';

import {
  getHostModuleLevel,
  pluginMetadataFields,
  validatePluginContributionsOwnership,
  validatePluginContributionsSideEntries,
  type PluginContributions,
  type PluginContributionsInput,
  type PluginInternalHostModules,
  type PluginLocalizedText,
  type PluginSide,
} from '@floway-dev/gateway-plugins-shared';

export interface FlowayPluginServerConfig {
  readonly entry: string;
}

export interface FlowayPluginWebConfig {
  readonly entry: string;
  readonly locales?: Readonly<Record<string, string>>;
}

export interface FlowayPluginConfig {
  readonly id: string;
  readonly name: PluginLocalizedText;
  readonly version: string;
  /** Keep very short (half a line to one line); rendered inline on the plugin card. */
  readonly description?: PluginLocalizedText;
  readonly author?: string;
  readonly homepage?: string;
  readonly contributions: PluginContributionsInput;
  readonly internalHostModules?: PluginInternalHostModules;
  readonly server?: FlowayPluginServerConfig;
  readonly web?: FlowayPluginWebConfig;
}

export interface ParsedFlowayPluginConfig extends Omit<FlowayPluginConfig, 'contributions'> {
  readonly contributions: PluginContributions;
}

const flowayPluginServerConfigSchema = z.object({
  entry: z.string().min(1),
}).strict();

const flowayPluginWebConfigSchema = z.object({
  entry: z.string().min(1),
  locales: z.record(z.string().min(1), z.string().min(1)).exactOptional(),
}).strict();

export const describeInvalidInternalHostModule = (
  side: PluginSide,
  specifier: string,
): string | null => {
  const level = getHostModuleLevel(side, specifier);
  if (level === 'internal') return null;
  return level === 'standard'
    ? `Host ${side} module "${specifier}" is a standard module and must not be listed in internalHostModules.${side}.`
    : `"${specifier}" is not a whitelisted ${side} host module.`;
};

const validateInternalHostModuleDeclarations = (
  config: {
    readonly internalHostModules?: PluginInternalHostModules;
    readonly server?: FlowayPluginServerConfig;
    readonly web?: FlowayPluginWebConfig;
  },
  ctx: z.RefinementCtx,
): void => {
  const { internalHostModules } = config;
  if (internalHostModules === undefined) return;
  for (const side of ['server', 'web'] as const satisfies readonly PluginSide[]) {
    const declared = internalHostModules[side];
    if (declared === undefined) continue;
    if (declared.length > 0 && config[side] === undefined) {
      ctx.addIssue({
        code: 'custom',
        path: ['internalHostModules', side],
        message: `internalHostModules.${side} cannot be declared when no ${side} entry is configured.`,
      });
    }
    for (const [index, specifier] of declared.entries()) {
      const error = describeInvalidInternalHostModule(side, specifier);
      if (error === null) continue;
      ctx.addIssue({
        code: 'custom',
        path: ['internalHostModules', side, index],
        message: error,
      });
    }
  }
};

const flowayPluginConfigSchema = z.object({
  ...pluginMetadataFields,
  server: flowayPluginServerConfigSchema.exactOptional(),
  web: flowayPluginWebConfigSchema.exactOptional(),
}).strict()
  .superRefine((config, ctx) => {
    validatePluginContributionsOwnership(config.id, config.contributions, ctx);
    validatePluginContributionsSideEntries(config, ctx);
    validateInternalHostModuleDeclarations(config, ctx);
  })
  .refine(
    config => config.server !== undefined || config.web !== undefined,
    { message: 'Plugin config must declare at least one of server or web entry' },
  );

export const defineFlowayPlugin = <const T extends FlowayPluginConfig>(config: T): T => config;

export const parseFlowayPluginConfig = (raw: unknown): ParsedFlowayPluginConfig =>
  flowayPluginConfigSchema.parse(raw);
