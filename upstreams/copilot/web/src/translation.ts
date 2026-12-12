import type {
  copilotEditorLocaleEn,
  copilotMonitoringSeriesLocaleEn,
  copilotSummaryLocaleEn,
  copilotValidationLocaleEn,
} from './locales/en';
import type { upstreamWebLocaleEn } from '@floway-dev/upstream-web/locales/en';
import { createTypedTranslation, type FlattenCatalog } from '@floway-dev/web-i18n';

type Texts = FlattenCatalog<
  typeof upstreamWebLocaleEn & {
    upstreams: {
      summary: typeof copilotSummaryLocaleEn;
      editor: {
        copilot: typeof copilotEditorLocaleEn;
        validation: typeof copilotValidationLocaleEn;
      };
    };
    monitoring: {
      upstreams: {
        series: {
          copilot: typeof copilotMonitoringSeriesLocaleEn;
        };
      };
    };
  }
>;

export const { useTranslation } = createTypedTranslation<Texts>();
