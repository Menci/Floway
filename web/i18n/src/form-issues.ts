import { useCallback } from 'react';
import { useTranslation as useI18nextTranslation } from 'react-i18next';

// A schema message is an i18n key when the catalogue has one, and otherwise text
// a parser produced about what the operator typed.
export const useIssueText = () => {
  const { i18n, t } = useI18nextTranslation();
  return useCallback(
    (message: string | undefined) => {
      if (message === undefined || !i18n.exists(message)) return message;
      return t(message);
    },
    [i18n, t],
  );
};
