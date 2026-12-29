import { describe, expect, it } from 'vitest';

import { adaptiveTimeContractRule } from '../../src/eslint-floway/adaptive-time-contract.ts';
import { lintFlowayRuleWithRepoConfig, type LintCase } from './harness.ts';

const appFile = 'web/app/src/__adaptive-time-fixture__.tsx';
const editorFile = 'web/ui-text-editor/src/__adaptive-time-fixture__.tsx';
const upstreamFile = 'upstreams/ollama/web/src/__adaptive-time-fixture__.tsx';
const uiFile = 'web/ui/src/__adaptive-time-fixture__.tsx';
const testFile = 'web/app/__tests__/__adaptive-time-fixture___test.tsx';

describe('floway/adaptive-time-contract ESLint rule', () => {
  it('blocks raw shortDate/relativeTime imports and raw <time> elements in UI packages while allowing adaptive time primitives and tests', () => {
    const blockedCases: Array<LintCase & { readonly label: string; readonly expected: string }> = [
      {
        label: 'named shortDate import in web/app',
        filePath: appFile,
        expected: 'forbiddenFormatter',
        code: `import { shortDate } from '@floway-dev/web-lib'; export const f = (v: string) => shortDate(v, 'en');`,
      },
      {
        label: 'aliased relativeTime import in upstream web',
        filePath: upstreamFile,
        expected: 'forbiddenFormatter',
        code: `import { relativeTime as rel } from '@floway-dev/web-lib'; export const f = (v: string) => rel(v, 'en', { now: 0 });`,
      },
      {
        label: 'namespace access to shortDate in editor package',
        filePath: editorFile,
        expected: 'forbiddenFormatter',
        code: `import * as webLib from '@floway-dev/web-lib'; export const f = (v: string) => webLib.shortDate(v, 'en');`,
      },
      {
        label: 're-exporting relativeTime from @floway-dev/web-lib',
        filePath: appFile,
        expected: 'forbiddenFormatter',
        code: `export { relativeTime } from '@floway-dev/web-lib';`,
      },
      {
        label: 'raw <time> JSX element in web/app',
        filePath: appFile,
        expected: 'rawTimeElement',
        code: 'export const Row = ({ at }: { at: string }) => <time dateTime={at}>{at}</time>;',
      },
    ];

    const allowedCases: Array<LintCase & { readonly label: string }> = [
      {
        label: 'AdaptiveTime, adaptiveTimeParts, shortDateRange, and dateTime in app UI',
        filePath: appFile,
        code: `
import { adaptiveTime, adaptiveTimeParts, dateTime, shortDateRange } from '@floway-dev/web-lib';
import { AdaptiveTime } from '@floway-dev/web-ui';
export const Row = ({ at }: { at: string }) => (
  <span title={dateTime(at, 'en')} data-a={adaptiveTime(at, 'en', { now: 0 })} data-b={adaptiveTimeParts(at, 'en', { now: 0 }).text} data-c={shortDateRange(at, at, 'en').from}>
    <AdaptiveTime value={at} />
  </span>
);
`,
      },
      {
        label: 'web/ui owns AdaptiveTime and may use <time> and raw formatters',
        filePath: uiFile,
        code: `
import { shortDate } from '@floway-dev/web-lib';
export const Primitive = ({ at }: { at: string }) => <time dateTime={at}>{shortDate(at, 'en')}</time>;
`,
      },
      {
        label: 'tests may import shortDate and relativeTime for assertions',
        filePath: testFile,
        code: `import { relativeTime, shortDate } from '@floway-dev/web-lib'; export const x = [shortDate, relativeTime];`,
      },
    ];

    const results = lintFlowayRuleWithRepoConfig(
      'adaptive-time-contract',
      adaptiveTimeContractRule.meta.messages,
      [...blockedCases, ...allowedCases],
    );

    blockedCases.forEach((item, index) => {
      const result = results[index]!;
      expect(result.fatalMessages, item.label).toEqual([]);
      expect(result.messageIds, item.label).toContain(item.expected);
    });

    allowedCases.forEach((item, index) => {
      const result = results[blockedCases.length + index]!;
      expect(result.fatalMessages, item.label).toEqual([]);
      expect(result.messageIds, item.label).toEqual([]);
    });
  });
});
