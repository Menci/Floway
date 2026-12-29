import { ChevronDown16Regular, ChevronUp16Regular, PersonPasskey16Regular } from '@fluentui/react-icons';
import { useNavigate } from 'react-router';

import { useTranslation } from '../i18n/translation';
import { useAuthStore } from '../stores/auth-store';
import {
  usePasskeyUiVariantStore,
  type AccountPasskeyVariant,
  type AdminPasskeyVariant,
  type LoginPasskeyVariant,
} from '../stores/passkey-ui-variant-store';
import { Button, Text } from '@floway-dev/web-winui';

function VariantRow<T extends string>({
  label,
  value,
  options,
  onChange,
}: {
  label: string;
  value: T;
  options: readonly { readonly id: T; readonly label: string }[];
  onChange: (next: T) => void;
}) {
  return (
    <div className="grid gap-1">
      <Text className="text-fui-fg2" size={200} weight="semibold">{label}</Text>
      <div className="flex flex-wrap gap-1">
        {options.map(option => (
          <Button
            appearance={value === option.id ? 'primary' : 'secondary'}
            key={option.id}
            onClick={() => onChange(option.id)}
            size="small"
          >
            {option.label}
          </Button>
        ))}
      </div>
    </div>
  );
}

// Temporary preview switcher for comparing passkey UI variants on a live
// instance. Uses only fluent-core primitives so the boot/login bundle stays
// within browserBundleAssertions.
export function PasskeyPreviewSwitcher() {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const session = useAuthStore(state => state.session);
  const { login, account, admin, collapsed, setLogin, setAccount, setAdmin, setCollapsed } = usePasskeyUiVariantStore();

  const loginOptions: readonly { readonly id: LoginPasskeyVariant; readonly label: string }[] = [
    { id: 'divider-group', label: t('settings.passkeyPreview.loginDividerGroup') },
    { id: 'below-submit', label: t('settings.passkeyPreview.loginBelowSubmit') },
    { id: 'inline-pair', label: t('settings.passkeyPreview.loginInlinePair') },
  ];

  const accountOptions: readonly { readonly id: AccountPasskeyVariant; readonly label: string }[] = [
    { id: 'expander', label: t('settings.passkeyPreview.accountExpander') },
    { id: 'dialog', label: t('settings.passkeyPreview.accountDialog') },
    { id: 'section', label: t('settings.passkeyPreview.accountSection') },
  ];

  const adminOptions: readonly { readonly id: AdminPasskeyVariant; readonly label: string }[] = [
    { id: 'checkbox-dialog', label: t('settings.passkeyPreview.adminCheckboxDialog') },
    { id: 'split-dialog', label: t('settings.passkeyPreview.adminSplitDialog') },
    { id: 'table-action', label: t('settings.passkeyPreview.adminTableAction') },
  ];

  if (collapsed) {
    return (
      <div className="fixed right-4 bottom-4 z-50">
        <Button
          appearance="secondary"
          aria-label={t('settings.passkeyPreview.expand')}
          icon={<PersonPasskey16Regular />}
          iconPosition="before"
          onClick={() => setCollapsed(false)}
          size="small"
        >
          <span className="inline-flex items-center gap-1">
            {t('settings.passkeyPreview.title')}
            <ChevronUp16Regular aria-hidden />
          </span>
        </Button>
      </div>
    );
  }

  return (
    <aside
      aria-label={t('settings.passkeyPreview.title')}
      className="fixed right-4 bottom-4 z-50 w-[min(360px,calc(100vw-32px))] rounded-[var(--winui-overlay-corner-radius)] border border-solid border-fui-stroke bg-[var(--colorNeutralBackground1)] p-3 shadow-lg"
    >
      <div className="flex items-center justify-between gap-2 pb-2 border-b border-b-solid border-fui-divider">
        <span className="inline-flex items-center gap-1.5">
          <PersonPasskey16Regular aria-hidden />
          <Text size={300} weight="semibold">{t('settings.passkeyPreview.title')}</Text>
        </span>
        <Button
          appearance="subtle"
          aria-label={t('settings.passkeyPreview.collapse')}
          icon={<ChevronDown16Regular />}
          onClick={() => setCollapsed(true)}
          size="small"
        />
      </div>

      <div className="mt-2.5 grid gap-2.5">
        <VariantRow label={t('settings.passkeyPreview.loginLabel')} onChange={setLogin} options={loginOptions} value={login} />
        <VariantRow label={t('settings.passkeyPreview.accountLabel')} onChange={setAccount} options={accountOptions} value={account} />
        <VariantRow label={t('settings.passkeyPreview.adminLabel')} onChange={setAdmin} options={adminOptions} value={admin} />

        {session !== null && (
          <div className="grid gap-1 pt-2 border-t border-t-solid border-fui-divider">
            <Text className="text-fui-fg2" size={200} weight="semibold">{t('settings.passkeyPreview.jumpLabel')}</Text>
            <div className="flex flex-wrap gap-1">
              <Button appearance="subtle" onClick={() => void navigate('/dashboard/settings')} size="small">
                {t('settings.passkeyPreview.jumpAccount')}
              </Button>
              {session.user.isAdmin && (
                <>
                  <Button appearance="subtle" onClick={() => void navigate('/dashboard/admin/users')} size="small">
                    {t('settings.passkeyPreview.jumpUsers')}
                  </Button>
                  <Button appearance="subtle" onClick={() => void navigate('/dashboard/admin/site-settings')} size="small">
                    {t('settings.passkeyPreview.jumpSite')}
                  </Button>
                </>
              )}
            </div>
          </div>
        )}
      </div>
    </aside>
  );
}
