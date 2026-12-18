// Core Floway plugin architecture invariant:
// Plugins ALWAYS adapt to the host; the host may freely break plugin
// compatibility at any time without backwards-compatibility shims.

import { z } from 'zod';

import {
  PLUGIN_ID_PATTERN,
  pluginContributionsSchema,
  type PluginContributions,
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
  readonly description?: string;
  readonly author?: string;
  readonly homepage?: string;
  readonly contributions: PluginContributions;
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

export const flowayPluginConfigSchema = z.object({
  id: z.string().regex(PLUGIN_ID_PATTERN, 'Plugin id must match /^[a-z0-9][a-z0-9._-]{0,63}$/'),
  name: z.string().min(1),
  version: z.string().min(1),
  description: z.string().exactOptional(),
  author: z.string().exactOptional(),
  homepage: z.url({ protocol: /^https?$/ }).exactOptional(),
  contributions: pluginContributionsSchema,
  server: flowayPluginServerConfigSchema.exactOptional(),
  web: flowayPluginWebConfigSchema.exactOptional(),
}).strict().refine(
  config => config.server !== undefined || config.web !== undefined,
  { message: 'Plugin config must declare at least one of server or web entry' },
);

export const defineFlowayPlugin = <const T extends FlowayPluginConfig>(config: T): T => config;

export const parseFlowayPluginConfig = (raw: unknown): FlowayPluginConfig =>
  flowayPluginConfigSchema.parse(raw) as FlowayPluginConfig;
