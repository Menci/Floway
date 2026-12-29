import { monospaceSizingRule } from './monospace-sizing.ts';
import { noMiddleDotRule } from './no-middle-dot.ts';
import { settingsRowContractRule } from './settings-row-contract.ts';

export { monospaceSizingRule, noMiddleDotRule, settingsRowContractRule };

export const flowayEslintPlugin = {
  meta: {
    name: 'floway',
  },
  rules: {
    'monospace-sizing': monospaceSizingRule,
    'no-middle-dot': noMiddleDotRule,
    'settings-row-contract': settingsRowContractRule,
  },
};

export default flowayEslintPlugin;
