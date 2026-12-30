import { z } from 'zod';

import {
  getHostModuleLevel,
  pluginMetadataFields,
  validatePluginContributionsOwnership,
  type PluginContributions,
  type PluginInternalHostModules,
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
  readonly name: string;
  readonly version: string;
  /** Keep very short (half a line to one line); rendered inline on the plugin card. */
  readonly description?: string;
  readonly author?: string;
  readonly homepage?: string;
  readonly contributions: PluginContributions;
  readonly internalHostModules?: PluginInternalHostModules;
  readonly server?: FlowayPluginServerConfig;
  readonly web?: FlowayPluginWebConfig;
}

const flowayPluginServerConfigSchema = z.object({
  entry: z.string().min(1),
}).strict();

const flowayPluginWebConfigSchema = z.object({
  entry: z.string().min(1),
  locales: z.record(z.string().min(1), z.string().min(1)).exactOptional(),
}).strict();

const validateInternalHostModuleDeclarations = (
  internalHostModules: PluginInternalHostModules | undefined,
  ctx: z.RefinementCtx,
): void => {
  if (internalHostModules === undefined) return;
  for (const side of ['server', 'web'] as const satisfies readonly PluginSide[]) {
    const declared = internalHostModules[side];
    if (declared === undefined) continue;
    for (const [index, specifier] of declared.entries()) {
      const level = getHostModuleLevel(side, specifier);
      if (level === 'internal') continue;
      const message = level === 'standard'
        ? `Host ${side} module "${specifier}" is a standard module and must not be listed in internalHostModules.${side}.`
        : `"${specifier}" is not a whitelisted ${side} host module.`;
      ctx.addIssue({
        code: 'custom',
        path: ['internalHostModules', side, index],
        message,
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
    validateInternalHostModuleDeclarations(config.internalHostModules, ctx);
  })
  .refine(
    config => config.server !== undefined || config.web !== undefined,
    { message: 'Plugin config must declare at least one of server or web entry' },
  );

export const defineFlowayPlugin = <const T extends FlowayPluginConfig>(config: T): T => config;

export const parseFlowayPluginConfig = (raw: unknown): FlowayPluginConfig =>
  flowayPluginConfigSchema.parse(raw);
