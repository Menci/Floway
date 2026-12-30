import { ApiDocsContent } from '../components/api-docs/content';
import { useTranslation } from '../i18n/translation';
import type { Route } from './+types/dashboard-services-api-docs';
import { requireDashboardSession } from './guards';
import { PageHeader } from '@floway-dev/web-ui';

export async function clientLoader({ request }: Route.ClientLoaderArgs) {
  requireDashboardSession(request);
  return null;
}

export default function DashboardServicesApiDocs() {
  const { t } = useTranslation();
  return (
    <section className="dashboard-page max-w-[1200px]">
      <PageHeader title={t('apiDocs.title')} />
      <ApiDocsContent />
    </section>
  );
}
