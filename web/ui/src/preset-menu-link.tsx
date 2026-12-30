import { ChevronDown12Regular } from '@fluentui/react-icons';

import {
  Link,
  Menu,
  MenuDivider,
  MenuItem,
  MenuItemRadio,
  MenuList,
  MenuPopover,
  MenuTrigger,
  makeStyles,
} from '@floway-dev/web-winui';

export interface PresetMenuItem<T extends string = string> {
  readonly id: T;
  readonly label: string;
}

const useStyles = makeStyles({
  // Offset `.fui-Link`'s `-5px` inline margin (`web/winui/src/winui/controls/field.css.ts`)
  // so its painted focus rect stays flush with the surrounding action slot and
  // does not clip inside zero-padded scrollports.
  linkSlot: {
    display: 'inline-flex',
    paddingInline: '5px',
  },
  linkTrigger: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: '4px',
    fontSize: 'var(--fontSizeBase200)',
    lineHeight: 'var(--lineHeightBase200)',
  },
});

export function PresetMenuLink<T extends string>({
  activeId,
  clearLabel,
  disabled = false,
  items,
  onClear,
  onSelect,
  triggerLabel,
}: {
  activeId: T | null;
  clearLabel?: string | undefined;
  disabled?: boolean | undefined;
  items: readonly PresetMenuItem<T>[];
  onClear?: (() => void) | undefined;
  onSelect: (id: T) => void;
  triggerLabel: string;
}) {
  const styles = useStyles();

  return (
    <span className={styles.linkSlot}>
      <Menu
        checkedValues={{ preset: activeId !== null ? [activeId] : [] }}
        hasCheckmarks
        positioning={{ position: 'below', align: 'end' }}
      >
        <MenuTrigger disableButtonEnhancement>
          <Link
            as="button"
            className={styles.linkTrigger}
            disabled={disabled}
            type="button"
          >
            <span>{triggerLabel}</span>
            <ChevronDown12Regular />
          </Link>
        </MenuTrigger>
        <MenuPopover>
          <MenuList>
            {items.map(item => (
              <MenuItemRadio
                key={item.id}
                name="preset"
                onClick={() => onSelect(item.id)}
                value={item.id}
              >
                {item.label}
              </MenuItemRadio>
            ))}
            {clearLabel !== undefined && onClear !== undefined && (
              <>
                <MenuDivider />
                <MenuItem onClick={onClear}>{clearLabel}</MenuItem>
              </>
            )}
          </MenuList>
        </MenuPopover>
      </Menu>
    </span>
  );
}
