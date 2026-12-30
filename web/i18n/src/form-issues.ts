import { useCallback } from 'react';
import { useTranslation as useI18nextTranslation } from 'react-i18next';

// A schema message is an i18n key when the catalogue has one, and otherwise text
// a parser produced about what the operator typed.
export const useIssueText = (ns?: string) => {
  const { i18n, t } = useI18nextTranslation(ns);
  return useCallback(
    (message: string | undefined) => {
      if (message === undefined) return message;
      if (ns !== undefined && i18n.exists(message, { ns })) return t(message, { ns });
      if (i18n.exists(message)) return t(message);
      return message;
    },
    [i18n, ns, t],
  );
};
