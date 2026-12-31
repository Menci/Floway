import { BranchForkFilled, BranchForkRegular } from '@fluentui/react-icons';
import { useId } from 'react';
import type { ComponentProps, Ref } from 'react';

import { useTranslation } from '../../i18n/translation';
import { permissionState, permissionValueLabel, type PermissionState, type PermissionValue } from './values';
import type { AccessPermission, AccessValues } from '@floway-dev/gateway-access-control';
import { Label, Radio, RadioGroup, Tooltip, makeStyles, tokens } from '@floway-dev/web-winui';

type Value = PermissionValue | undefined;

const useStyles = makeStyles({
  // Shared column tracks align boolean and edit-level permission choices.
  grid: {
    display: 'grid', gridTemplateColumns: 'minmax(0, 1fr) minmax(0, 380px)',
    columnGap: tokens.spacingHorizontalL, rowGap: tokens.spacingVerticalL, minWidth: 0,
    '@media (max-width: 680px)': { gridTemplateColumns: 'minmax(0, 1fr)', rowGap: tokens.spacingVerticalS },
  },
  choices: {
    '&.fui-RadioGroup.fui-RadioGroup': { display: 'grid', gap: 0, minWidth: 0 },
    '& .fui-Radio.fui-Radio': { minWidth: 0, margin: 0 },
    '& .fui-Radio__label': { minWidth: 0 },
  },
});

const choiceValue = (permission: AccessPermission, choice: string): PermissionValue => {
  if (choice === 'on') return true;
  if (choice === 'off') return permission === 'Upstream.Edit' ? 'off' : false;
  if (choice === 'models' || choice === 'full') return choice;
  throw new Error(`Unknown permission choice: ${choice}`);
};

export function PermissionFields({ disabled, inherited, onChange, permissions, values }: {
  disabled: boolean;
  inherited?: AccessValues | undefined;
  onChange: (permission: AccessPermission, value: Value) => void;
  permissions: readonly AccessPermission[];
  values: AccessValues;
}) {
  const { t } = useTranslation();
  const styles = useStyles();
  const levelColumns = permissions.includes('Upstream.Edit');
  return <fieldset className="m-0 p-0 border-0 min-w-0" data-permission-editor="radio">
    <legend className="p-0 mb-2 text-[14px] leading-5 font-normal">{t('permissions.fields.permissions')}</legend>
    <div className={styles.grid}>{permissions.map(permission => <PermissionField
      disabled={disabled} inherited={inherited?.[permission]} key={permission} levelColumns={levelColumns}
      onChange={value => onChange(permission, value)} permission={permission} styles={styles} value={values[permission]}
    />)}</div>
  </fieldset>;
}

function PermissionField({ disabled, inherited, levelColumns, onChange, permission, styles, value }: {
  disabled: boolean;
  inherited: Value;
  levelColumns: boolean;
  onChange: (value: Value) => void;
  permission: AccessPermission;
  styles: ReturnType<typeof useStyles>;
  value: Value;
}) {
  const { t } = useTranslation();
  const id = useId();
  const inheriting = value === undefined;
  const inheritedChoice = inherited === undefined ? undefined : permissionState(inherited);
  const selected = inheriting ? inheritedChoice : permissionState(value);
  const choices: readonly PermissionState[] = permission === 'Upstream.Edit' ? ['off', 'models', 'full'] : ['off', 'on'];
  const Marker = inheriting ? BranchForkFilled : BranchForkRegular;
  const sourceId = `${id}-source`;
  const inheritedId = `${id}-inherited`;
  const inheritedLabel = inherited === undefined ? null : permissionValueLabel(inherited, t);
  const tooltip = inheritedLabel && t(`permissions.inheritance.${inheriting ? 'tooltipActive' : 'tooltipOverridden'}`, { value: inheritedLabel });
  const toggleSelected = (choice: PermissionState) => onChange(inheriting ? choiceValue(permission, choice) : undefined);

  return <div className="contents" data-permission-field={permission} data-permission-source={inheriting ? 'inherited' : 'explicit'}>
    <div className="flex self-start items-center min-w-0 min-h-[34px]">
      <Label id={id} style={{ color: inheriting ? tokens.colorNeutralForeground2 : tokens.colorNeutralForeground1, fontWeight: inheriting ? tokens.fontWeightRegular : tokens.fontWeightMedium }}>{t(`permissions.permissions.${permission}`)}</Label>
      <span aria-live="polite" className="sr-only" id={sourceId}>{t(`permissions.inheritance.${inheriting ? 'currentlyInherited' : 'explicitAssignment'}`)}</span>
      {inheritedLabel && <span className="sr-only" id={inheritedId}>{t('permissions.inheritance.inheritedValue', { value: inheritedLabel })}</span>}
    </div>
    <RadioGroup
      aria-describedby={sourceId} aria-labelledby={id} className={styles.choices} disabled={disabled} layout="horizontal"
      onChange={(_, option) => onChange(choiceValue(permission, option.value))}
      style={{ gridTemplateColumns: levelColumns ? 'minmax(0, 1fr) minmax(0, 1.6fr) minmax(0, 1fr)' : 'repeat(2, minmax(0, 1fr))' }} value={selected ?? ''}
    >
      {choices.map(choice => {
        const isInherited = choice === inheritedChoice;
        const radio = (root?: ComponentProps<typeof Radio>['root']) => <Radio
          input={{
            'aria-label': t(`permissions.states.${choice}`),
            'aria-describedby': isInherited ? `${sourceId} ${inheritedId}` : sourceId,
            // Handle Space before native activation so the source toggles once.
            onClick: () => { if (selected === choice) toggleSelected(choice); },
            onKeyDown: event => {
              if (event.key === ' ' && selected === choice) {
                event.preventDefault();
                toggleSelected(choice);
              }
            },
          }} key={choice} {...(root ? { root } : {})} value={choice}
          label={<span className="inline-flex items-center gap-1 min-w-0">
            <span className="floway-control-label whitespace-nowrap">{t(`permissions.states.${choice}`)}</span>
            {isInherited && <span
              aria-hidden
              className="inline-flex flex-none"
              data-inherited-value-icon="branch"
              data-inheritance-active={inheriting}
              data-inheritance-glyph={inheriting ? 'filled' : 'regular'}
              style={{ color: inheriting ? tokens.colorBrandForeground1 : tokens.colorNeutralForeground2 }}
            >
              {/* Keep the pointer on the same trigger when Space replaces the glyph. */}
              <Marker style={{ width: 16, height: 16, pointerEvents: 'none' }} />
            </span>}
          </span>}
        />;
        // Radio routes top-level trigger props to its input. Use the root slot
        // so Tooltip also covers the label and the full option surface.
        // https://github.com/microsoft/fluentui/blob/4aa1084999a8c1ac7245724ad6c76210fe80acf6/packages/react-components/react-radio/library/src/components/Radio/useRadio.tsx#L56-L83
        // https://github.com/microsoft/fluentui/blob/4aa1084999a8c1ac7245724ad6c76210fe80acf6/packages/react-components/react-radio/library/src/components/Radio/renderRadio.tsx#L14-L20
        return isInherited && tooltip ? <Tooltip content={tooltip} key={choice} relationship="description">{triggerProps => radio({ ...triggerProps, ref: triggerProps.ref as Ref<HTMLSpanElement> })}</Tooltip> : radio();
      })}
    </RadioGroup>
  </div>;
}
