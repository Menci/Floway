import { adaptiveTimeContractRule } from './adaptive-time-contract.ts';
import { monospaceSizingRule } from './monospace-sizing.ts';
import { noMiddleDotRule } from './no-middle-dot.ts';

export { adaptiveTimeContractRule, monospaceSizingRule, noMiddleDotRule };

export const flowayEslintPlugin = {
  meta: {
    name: 'floway',
  },
  rules: {
    'adaptive-time-contract': adaptiveTimeContractRule,
    'monospace-sizing': monospaceSizingRule,
    'no-middle-dot': noMiddleDotRule,
  },
};

export default flowayEslintPlugin;
