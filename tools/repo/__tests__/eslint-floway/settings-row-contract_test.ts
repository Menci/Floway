import { describe, expect, it } from 'vitest';

import { settingsRowContractRule } from '../../src/eslint-floway/settings-row-contract.ts';
import { lintFlowayRuleWithRepoConfig, type LintCase } from './harness.ts';

const appFile = 'web/app/src/__settings-row-contract-fixture__.tsx';
const testFile = 'web/app/__tests__/__settings-row-contract-fixture___test.tsx';

describe('floway/settings-row-contract ESLint rule', () => {
  it('blocks call-site pixel widths, composite SettingsExpander headers, and StatusBadge in settings descriptions while permitting valid WinUI settings rows', () => {
    const blockedCases: Array<LintCase & { readonly label: string; readonly expected: string }> = [
      {
        label: 'fixed pixel width wrapper inside SettingsCard action',
        filePath: appFile,
        expected: 'actionWidth',
        code: `
export const View = () => (
  <SettingsCard
    action={<div className="w-[360px] max-w-full"><Input /></div>}
    header="External URL"
  />
);
`,
      },
      {
        label: 'fixed pixel width via module constant inside SettingsExpanderItem action',
        filePath: appFile,
        expected: 'actionWidth',
        code: `
const CONTROL_SLOT_CLASS = 'w-[360px] max-w-full';
export const View = () => (
  <SettingsExpanderItem
    action={<div className={CONTROL_SLOT_CLASS}><Input /></div>}
    header="Issuer"
  />
);
`,
      },
      {
        label: 'hardcoded !w-[200px] on Input inside SettingsCard action',
        filePath: appFile,
        expected: 'actionWidth',
        code: `
export const View = () => (
  <SettingsCard
    action={<Input className="!w-[200px] max-w-full" />}
    header="Option"
  />
);
`,
      },
      {
        label: 'hardcoded max-w-[220px] on read-only Text inside SettingsCard action',
        filePath: appFile,
        expected: 'actionWidth',
        code: `
export const View = () => (
  <SettingsCard
    action={<Text className="text-fui-fg2 max-w-[220px]">alice</Text>}
    header="Single sign-on"
  />
);
`,
      },
      {
        label: 'hardcoded max-w-[min(280px,100%)] inside SettingsCard action',
        filePath: appFile,
        expected: 'actionWidth',
        code: `
export const View = () => (
  <SettingsCard
    action={<Text className="max-w-[min(280px,100%)]">alice@example.com</Text>}
    header="Email"
  />
);
`,
      },
      {
        label: 'Griffel makeStyles hardcoded maxWidth inside SettingsCard action',
        filePath: appFile,
        expected: 'actionWidth',
        code: `
const useStyles = makeStyles({
  emailReadout: { maxWidth: 'min(280px, 100%)' },
});
export const View = () => {
  const styles = useStyles();
  return (
    <SettingsCard
      action={<Text className={mergeClasses(styles.emailReadout, 'text-fui-fg2')}>alice@example.com</Text>}
      header="Email"
    />
  );
};
`,
      },
      {
        label: 'select-min-width workaround on SettingsCard action div',
        filePath: appFile,
        expected: 'actionWidth',
        code: `
export const View = () => (
  <SettingsCard
    action={<div className="w-[var(--floway-select-min-width,var(--winui-combo-box-min-width))] max-w-full"><Input /></div>}
    header="Site name"
  />
);
`,
      },
      {
        label: 'composite count + button div inside SettingsExpander action',
        filePath: appFile,
        expected: 'expanderCompositeAction',
        code: `
export const View = () => (
  <SettingsExpander
    action={
      <div className="flex items-center gap-3">
        <Text>2 passkeys</Text>
        <Button>Add passkey</Button>
      </div>
    }
    header="Passkeys"
  >
    <div />
  </SettingsExpander>
);
`,
      },
      {
        label: 'composite cluster on left side of || fallback in SettingsExpander action',
        filePath: appFile,
        expected: 'expanderCompositeAction',
        code: `
export const View = ({ hasPasskeys }: { hasPasskeys: boolean }) => (
  <SettingsExpander
    action={(hasPasskeys && <div><Text>2</Text><Button>Add</Button></div>) || <Button>Add</Button>}
    header="Passkeys"
  >
    <div />
  </SettingsExpander>
);
`,
      },
      {
        label: 'direct StatusBadge inside SettingsExpanderItem description',
        filePath: appFile,
        expected: 'statusBadgeInDescription',
        code: `
export const View = () => (
  <SettingsExpanderItem
    description={<span><StatusBadge tone="success">Synced</StatusBadge><span>Added today</span></span>}
    header="Touch ID"
  />
);
`,
      },
      {
        label: 'StatusBadge inside local helper component rendered in SettingsExpanderItem description',
        filePath: appFile,
        expected: 'statusBadgeInDescription',
        code: `
function PasskeyMeta() {
  return <span><StatusBadge tone="neutral">Device-bound</StatusBadge></span>;
}
export const View = () => (
  <SettingsExpanderItem
    description={<PasskeyMeta />}
    header="YubiKey"
  />
);
`,
      },
    ];

    const allowedCases: Array<LintCase & { readonly label: string }> = [
      {
        label: 'exported SETTINGS_CONTROL_WIDTH_CLASS and SETTINGS_READOUT_MAX_WIDTH_CLASS',
        filePath: appFile,
        code: `
import { SETTINGS_CONTROL_WIDTH_CLASS, SETTINGS_READOUT_MAX_WIDTH_CLASS } from '@floway-dev/web-ui';
export const View = () => (
  <>
    <SettingsExpanderItem
      action={<div className={SETTINGS_CONTROL_WIDTH_CLASS}><Text>https://example.com</Text></div>}
      header="Redirect URI"
    />
    <SettingsCard
      action={<Text className={SETTINGS_READOUT_MAX_WIDTH_CLASS}>alice@example.com</Text>}
      header="Email"
    />
  </>
);
`,
      },
      {
        label: 'ternary switching between single Text and single Button in SettingsExpander action',
        filePath: appFile,
        code: `
export const View = ({ hasPasskeys }: { hasPasskeys: boolean }) => (
  <SettingsExpander
    action={hasPasskeys ? <Text>2 passkeys</Text> : <Button>Add passkey</Button>}
    expandable={hasPasskeys}
    header="Passkeys"
  >
    <div />
  </SettingsExpander>
);
`,
      },
      {
        label: 'multiple icon buttons inside SettingsExpanderItem (child row, not expander header)',
        filePath: appFile,
        code: `
export const View = () => (
  <SettingsExpanderItem
    action={<div className="flex items-center gap-1"><TooltipIconButton /><TooltipIconButton /></div>}
    header="Touch ID"
  />
);
`,
      },
      {
        label: 'plain secondary Text metadata in SettingsExpanderItem description',
        filePath: appFile,
        code: `
function PasskeyMeta() {
  return <span><Text>Added today</Text><Text>/</Text><Text>Never used</Text></span>;
}
export const View = () => (
  <SettingsExpanderItem
    description={<PasskeyMeta />}
    header="Touch ID"
  />
);
`,
      },
      {
        label: 'test files are excluded from production rule',
        filePath: testFile,
        code: `
export const Fixture = () => (
  <SettingsCard action={<div className="w-[360px]"><Input /></div>} header="Test" />
);
`,
      },
    ];

    const results = lintFlowayRuleWithRepoConfig(
      'settings-row-contract',
      settingsRowContractRule.meta.messages,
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
