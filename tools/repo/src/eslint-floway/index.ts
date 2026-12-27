import { monospaceSizingRule } from './monospace-sizing.ts';
import { noMiddleDotRule } from './no-middle-dot.ts';

export { monospaceSizingRule, noMiddleDotRule };

export const flowayEslintPlugin = {
  meta: {
    name: 'floway',
  },
  rules: {
    'monospace-sizing': monospaceSizingRule,
    'no-middle-dot': noMiddleDotRule,
  },
};

export default flowayEslintPlugin;
