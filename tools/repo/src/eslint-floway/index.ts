import { adaptiveTimeContractRule } from './adaptive-time-contract.ts';
import { monospaceSizingRule } from './monospace-sizing.ts';
import { noMiddleDotRule } from './no-middle-dot.ts';
import { settingsRowContractRule } from './settings-row-contract.ts';

export { adaptiveTimeContractRule, monospaceSizingRule, noMiddleDotRule, settingsRowContractRule };

export const flowayEslintPlugin = {
  meta: {
    name: 'floway',
  },
  rules: {
    'adaptive-time-contract': adaptiveTimeContractRule,
    'monospace-sizing': monospaceSizingRule,
    'no-middle-dot': noMiddleDotRule,
    'settings-row-contract': settingsRowContractRule,
  },
};

export default flowayEslintPlugin;
