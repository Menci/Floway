import type { InfoButtonProps } from '@fluentui/react-components';

import { Switch } from './fluent-form-controls';
import { fluentComponents } from '@floway-dev/web-winui';

const { InfoButton } = fluentComponents;

// A switch with an optional info popover. The info button sits outside the
// Switch rather than inside its label, because a Switch injects `htmlFor` into
// that label: a button placed there toggles the switch instead of opening its
// own popover, which is also why `infoLabelSlot` is not usable here.
export function SwitchSetting({ checked, description, disabled, label, onChange }: {
  checked: boolean;
  description?: NonNullable<InfoButtonProps['info']> | undefined;
  disabled?: boolean | undefined;
  label: string;
  onChange: (checked: boolean) => void;
}) {
  return <span className="inline-flex items-center gap-1">
    <Switch checked={checked} disabled={disabled} label={label} onChange={(_, data) => onChange(data.checked)} />
    {description !== undefined && <InfoButton info={description} />}
  </span>;
}
