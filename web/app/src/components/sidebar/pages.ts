import {
  Apps24Color,
  ChartMultiple24Color,
  Chat24Color,
  Clipboard24Color,
  Cloud24Color,
  Database24Color,
  DataPie24Color,
  DocumentText24Color,
  Gauge24Color,
  LockShield24Color,
  People24Color,
  Person24Color,
  PersonKey24Color,
  SearchSparkle24Color,
  ShareAndroid24Color,
  Settings24Color,
  TextEditStyle24Color,
} from '@fluentui/react-icons';
import type { FluentIcon } from '@fluentui/react-icons';

export interface DashboardPage {
  to: string;
  labelKey: string;
  icon: FluentIcon;
  adminOnly?: boolean;
  permissions?: boolean;
  upstreams?: boolean;
}

export interface NavGroup {
  labelKey?: string;
  adminOnly?: boolean;
  items: DashboardPage[];
}

// Windows 11 Settings renders 20px full-bleed multi-color navigation icons
// (`NavigationViewItemOnLeftIconBoxHeight = 20`) instead of stock
// NavigationView's 16px monochrome glyphs, as also mirrored by Microsoft's
// in-box Windows MIDI tools. Fluent's 24-cut carries ~20px of painted ink
// inside its 24px viewBox (where the 20-cut carries ~16px), matching the same
// substitution `web/ui/src/settings-card.tsx` makes.
// https://github.com/microsoft/MIDI/blob/d6b4a2f7176e3e31d542380e89f53109cd94d482/src/in-box/user-tools/midi-multitool/MainWindow.xaml#L172-L176
export const navGroups: NavGroup[] = [
  {
    items: [
      { to: '/dashboard/playground', labelKey: 'playground.title', icon: Chat24Color },
    ],
  },
  {
    labelKey: 'app.navigation.groups.providers',
    items: [
      { to: '/dashboard/providers/upstreams', labelKey: 'upstreams.title', icon: Cloud24Color, upstreams: true },
      { to: '/dashboard/providers/search', labelKey: 'search.title', icon: SearchSparkle24Color, adminOnly: true },
      { to: '/dashboard/providers/proxy', labelKey: 'proxies.title', icon: ShareAndroid24Color, adminOnly: true },
      { to: '/dashboard/providers/model-aliases', labelKey: 'models.aliases.title', icon: TextEditStyle24Color, adminOnly: true },
    ],
  },
  {
    labelKey: 'app.navigation.groups.services',
    items: [
      { to: '/dashboard/services/api-keys', labelKey: 'apiKeys.title', icon: PersonKey24Color },
      { to: '/dashboard/services/api-docs', labelKey: 'apiDocs.title', icon: DocumentText24Color },
    ],
  },
  {
    labelKey: 'app.navigation.groups.monitor',
    items: [
      { to: '/dashboard/monitor/requests', labelKey: 'requests.title', icon: Clipboard24Color },
      { to: '/dashboard/monitor/usage', labelKey: 'monitoring.usage.title', icon: DataPie24Color },
      { to: '/dashboard/monitor/performance', labelKey: 'monitoring.performance.title', icon: Gauge24Color },
    ],
  },
  {
    labelKey: 'app.navigation.groups.admin',
    items: [
      { to: '/dashboard/admin/users', labelKey: 'directory.title', icon: People24Color, adminOnly: true },
      { to: '/dashboard/admin/quotas', labelKey: 'quotas.title', icon: ChartMultiple24Color },
      { to: '/dashboard/admin/permissions', labelKey: 'permissions.title', icon: LockShield24Color, permissions: true },
      { to: '/dashboard/admin/plugins', labelKey: 'plugins.title', icon: Apps24Color, adminOnly: true },
      { to: '/dashboard/admin/backup-restore', labelKey: 'backupRestore.title', icon: Database24Color, adminOnly: true },
      { to: '/dashboard/admin/site-settings', labelKey: 'settings.site.title', icon: Settings24Color, adminOnly: true },
    ],
  },
];

// The account page is reached from the drawer's footer, where the row carries
// the signed-in user's name rather than the page's own; everything else that
// names a page -- the selection indicator, the document title -- still needs it
// under its own label.
export const accountPage: DashboardPage = {
  to: '/dashboard/settings',
  labelKey: 'settings.account.title',
  icon: Person24Color,
};

export const dashboardPages: DashboardPage[] = [...navGroups.flatMap(group => group.items), accountPage];
