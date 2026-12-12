import { requireDashboardSession } from './guards';
import { ApiDocsContent } from '../components/api-docs/content';
import { useTranslation } from '../i18n/translation';
import { DashboardPageHeader } from '@floway-dev/web-ui';

export async function clientLoader() {
  requireDashboardSession();
  return null;
}

export default function DashboardServicesApiDocs() {
  const { t } = useTranslation();
  return (
    <section className="dashboard-page max-w-[1200px]">
      <DashboardPageHeader description={t('apiDocs.description')} title={t('apiDocs.title')} />
      <ApiDocsContent />
    </section>
  );
}
