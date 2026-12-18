import { scanPluginEntryModule } from '@floway-dev/gateway-plugins/archive';

export const auditPluginBundleJs = (source: string, filename: string): readonly string[] => {
  const scan = scanPluginEntryModule(filename, source);
  return [
    ...scan.syntaxErrors.map(msg => `Syntax error in ${filename}: ${msg}`),
    ...scan.disallowedImports.map(item => item.message),
  ];
};
