import { ArrowDownload24Regular, ArrowDownloadRegular, ArrowUpload24Regular, ArrowUploadRegular } from '@fluentui/react-icons';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

import { requireDashboardAdmin } from './guards';
import { api, callApi } from '../api/client';
import { BACKUP_FILE_VERSION, parseBackupFile, type BackupFile, type BackupParseFailure } from '../components/backup-restore/file';
import { BackupFilePicker, BackupFileStats, BackupFileSummary } from '../components/backup-restore/file-picker';
import { OperationSurface, OperationSurfaceBanner, OperationSurfaceRow } from '../components/backup-restore/operation-surface';
import { countRecords, PREVIEW_LABEL_KEYS, recordSummary } from '../components/backup-restore/summary';
import { ConfirmDialog } from '../components/ui/confirm-dialog';
import { DashboardPageHeader } from '../components/ui/dashboard-page-header';
import { SETTINGS_PAGE_CLASS, SETTINGS_SECTION_HEADER_CLASS } from '../components/ui/layout';
import { OutcomeMessageBar } from '../components/ui/outcome-message-bar';
import { useOutcomeToasts } from '../components/ui/outcome-toast';
import { SectionHeader } from '../components/ui/section-header';
import { useDialogInvocation } from '../components/ui/use-dialog-invocation';
import { fluentComponents } from '../fluent';
import { useTranslation, type TFunction } from '../i18n/translation';
import { formatCount } from '../lib/format-number';
import { dateTime } from '../lib/format-time';
import { useLocale } from '../lib/use-locale';

const {
  Button,
  Checkbox,
  Field,
  Spinner,
  Text,
} = fluentComponents;

interface ImportErrorState {
  message: string;
  details?: string | undefined;
}

const formatParseError = (failure: BackupParseFailure, t: TFunction): ImportErrorState => {
  switch (failure.kind) {
  case 'invalidJson':
    return { message: t('backupRestore.import.errorInvalidJson') };
  case 'unsupportedVersion':
    return {
      message: t('backupRestore.import.errorUnsupportedVersion', {
        found: String(failure.found),
        expected: String(failure.expected),
      }),
    };
  case 'invalidStructure':
    return {
      message: t('backupRestore.import.errorInvalidStructure'),
      ...(failure.details !== undefined ? { details: failure.details } : {}),
    };
  }
};

export async function clientLoader() {
  await requireDashboardAdmin();
  return null;
}

export default function DashboardAdminBackupRestore() {
  const { t } = useTranslation();
  const locale = useLocale();
  const toasts = useOutcomeToasts();

  const [includePerformance, setIncludePerformance] = useState(false);
  const [exporting, setExporting] = useState(false);
  const [exportError, setExportError] = useState<string | null>(null);

  const [importFile, setImportFile] = useState<File | null>(null);
  const [importParsedData, setImportParsedData] = useState<BackupFile | null>(null);
  const [replaceExisting, setReplaceExisting] = useState(false);
  const [importing, setImporting] = useState(false);
  const [importError, setImportError] = useState<ImportErrorState | null>(null);

  const [dragOver, setDragOver] = useState(false);
  const fileInputRef = useRef<HTMLInputElement>(null);

  const confirmDialog = useDialogInvocation<void>();

  const handleExport = useCallback(async () => {
    if (exporting) return;
    setExporting(true);
    setExportError(null);

    const handle = toasts.start(t('backupRestore.export.pending'));
    const result = await callApi(() => api.api.export.$get({
      query: includePerformance ? { include_performance: '1' } : {},
    }));

    if (result.error) {
      handle.settle();
      setExportError(result.error.message);
      setExporting(false);
      return;
    }

    const json = JSON.stringify(result.data, null, 2);
    const blob = new Blob([json], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement('a');
    anchor.href = url;
    const date = result.data.exportedAt.slice(0, 10);
    anchor.download = `floway-export-${date}.json`;
    document.body.appendChild(anchor);
    anchor.click();
    document.body.removeChild(anchor);
    URL.revokeObjectURL(url);

    setExporting(false);
    handle.succeed(t('backupRestore.export.success', { name: anchor.download }));
  }, [exporting, includePerformance, t, toasts]);

  // Without aborting, a second file dropped mid-read leaves two reads racing and
  // the later-finishing one wins. `abort()` raises neither `load` nor `error`,
  // so the losing read reaches no state at all.
  const readerRef = useRef<FileReader | null>(null);
  useEffect(() => () => readerRef.current?.abort(), []);

  const handleFile = useCallback(
    (file: File) => {
      setImportError(null);
      readerRef.current?.abort();

      const reader = new FileReader();
      readerRef.current = reader;
      reader.onload = () => {
        readerRef.current = null;
        const result = parseBackupFile(reader.result as string);
        if (!result.ok) {
          setImportError(formatParseError(result, t));
          setImportFile(null);
          setImportParsedData(null);
          return;
        }
        setImportFile(file);
        setImportParsedData(result.payload);
      };
      reader.onerror = () => {
        readerRef.current = null;
        setImportError({ message: t('backupRestore.import.errorReadFile') });
      };
      reader.readAsText(file);
    },
    [t],
  );

  const handleFileSelect = useCallback(
    (e: React.ChangeEvent<HTMLInputElement>) => {
      const file = e.target.files?.[0];
      if (file) handleFile(file);
      // Reset so re-selecting the same file triggers onChange again
      e.target.value = '';
    },
    [handleFile],
  );

  const handleDrop = useCallback(
    (e: React.DragEvent) => {
      e.preventDefault();
      setDragOver(false);
      const file = e.dataTransfer.files?.[0];
      if (file) handleFile(file);
    },
    [handleFile],
  );

  const handleDragOver = useCallback((e: React.DragEvent) => {
    e.preventDefault();
    setDragOver(true);
  }, []);

  const handleDragLeave = useCallback((e: React.DragEvent) => {
    if (e.currentTarget.contains(e.relatedTarget as Node | null)) return;
    setDragOver(false);
  }, []);

  const dropHandlers = useMemo(
    () => ({ onDragLeave: handleDragLeave, onDragOver: handleDragOver, onDrop: handleDrop }),
    [handleDragLeave, handleDragOver, handleDrop],
  );

  const openFilePicker = useCallback(() => fileInputRef.current?.click(), []);

  const handleChangeFile = useCallback(() => {
    setImportFile(null);
    setImportParsedData(null);
    setImportError(null);
    fileInputRef.current?.click();
  }, []);

  const doImport = useCallback(async () => {
    if (importing || !importParsedData) return;
    setImporting(true);
    setImportError(null);

    const handle = toasts.start(t('backupRestore.import.pending'));
    const result = await callApi(() => api.api.import.$post({
      json: {
        version: BACKUP_FILE_VERSION,
        mode: replaceExisting ? 'replace' : 'merge',
        data: importParsedData.data,
      },
    }));

    if (result.error) {
      handle.settle();
      setImportError({ message: result.error.message });
      setImporting(false);
      return;
    }

    setImportFile(null);
    setImportParsedData(null);
    setImporting(false);
    const summary = recordSummary(result.data.imported, t, locale);
    handle.succeed(summary
      ? t('backupRestore.import.success', { summary })
      : t('backupRestore.import.successEmpty'));
  }, [importParsedData, importing, locale, replaceExisting, t, toasts]);

  const handleImportClick = useCallback(() => {
    if (importing || !importParsedData) return;
    if (replaceExisting) {
      confirmDialog.open();
      return;
    }
    void doImport();
  }, [confirmDialog, doImport, importParsedData, importing, replaceExisting]);

  const exportedAt = useMemo(() => {
    if (!importParsedData) return undefined;
    return Number.isNaN(Date.parse(importParsedData.exportedAt))
      ? undefined
      : dateTime(importParsedData.exportedAt, locale);
  }, [importParsedData, locale]);

  return (
    <section className="dashboard-page max-w-[960px]">
      <DashboardPageHeader description={t('backupRestore.description')} title={t('backupRestore.title')} />

      <div className={SETTINGS_PAGE_CLASS}>
        <div className={SETTINGS_SECTION_HEADER_CLASS}>
          <SectionHeader level={4} title={t('backupRestore.export.heading')} />
        </div>

        <OperationSurface
          action={
            <Button
              appearance="primary"
              disabledFocusable={exporting}
              icon={exporting ? <Spinner size="tiny" /> : <ArrowDownloadRegular />}
              onClick={() => void handleExport()}
            >
              {t('backupRestore.export.button')}
            </Button>
          }
          description={t('backupRestore.export.description')}
          icon={<ArrowDownload24Regular />}
          title={t('backupRestore.export.cardTitle')}
        >
          <OperationSurfaceRow>
            {/* A check box rather than a switch, because nothing is exported until
                the command above is pressed: "Use a checkbox when the user has to
                perform extra steps for changes to be effective."
                https://github.com/MicrosoftDocs/windows-dev-docs/blob/d084ff89ad3d6da237a8737e325a6407ddb0ee41/hub/apps/develop/ui/controls/toggles.md#L41 */}
            <Field hint={t('backupRestore.export.includePerformanceHint')}>
              <Checkbox
                checked={includePerformance}
                label={t('backupRestore.export.includePerformance')}
                onChange={(_, data) => setIncludePerformance(!!data.checked)}
              />
            </Field>
          </OperationSurfaceRow>
        </OperationSurface>

        {exportError && (
          <OutcomeMessageBar onDismiss={() => setExportError(null)}>{exportError}</OutcomeMessageBar>
        )}

        <div className={SETTINGS_SECTION_HEADER_CLASS}>
          <SectionHeader level={4} title={t('backupRestore.import.heading')} />
        </div>

        <OperationSurface
          description={t('backupRestore.import.description')}
          drop={dropHandlers}
          icon={<ArrowUpload24Regular />}
          title={t('backupRestore.import.cardTitle')}
        >
          {importParsedData && importFile
            ? <>
                <OperationSurfaceRow accepting={dragOver}>
                  <BackupFileSummary
                    action={
                      <Button disabled={importing} onClick={handleChangeFile}>
                        {t('backupRestore.import.change')}
                      </Button>
                    }
                    exportedAt={exportedAt}
                    name={t('backupRestore.import.fileSelected', {
                      name: importFile.name,
                      size: importFile.size,
                    })}
                  />
                </OperationSurfaceRow>

                <OperationSurfaceRow>
                  <BackupFileStats
                    items={PREVIEW_LABEL_KEYS.map(key => ({
                      key,
                      label: t(`backupRestore.import.previewLabel.${key}`),
                      value: formatCount(countRecords(importParsedData.data)[key], locale),
                    }))}
                  />
                </OperationSurfaceRow>

                <OperationSurfaceRow>
                  <Field hint={t('backupRestore.import.replaceHint')}>
                    <Checkbox
                      checked={replaceExisting}
                      disabled={importing}
                      label={t('backupRestore.import.replace')}
                      onChange={(_, data) => setReplaceExisting(!!data.checked)}
                    />
                  </Field>
                </OperationSurfaceRow>

                {replaceExisting && (
                  <OperationSurfaceBanner>
                    <OutcomeMessageBar intent="warning">
                      {t('backupRestore.import.replaceWarning')}
                    </OutcomeMessageBar>
                  </OperationSurfaceBanner>
                )}

                <OperationSurfaceRow>
                  <div className="flex justify-end">
                    <Button
                      appearance="primary"
                      disabledFocusable={importing}
                      icon={importing ? <Spinner size="tiny" /> : <ArrowUploadRegular />}
                      onClick={handleImportClick}
                    >
                      {t('backupRestore.import.button')}
                    </Button>
                  </div>
                </OperationSurfaceRow>
              </>
            : <BackupFilePicker
                accepting={dragOver}
                glyph={<ArrowUpload24Regular />}
                onClick={openFilePicker}
                prompt={dragOver
                  ? t('backupRestore.import.dropzoneActive')
                  : t('backupRestore.import.dropzone')}
              />}
        </OperationSurface>

        {importError && (
          <OutcomeMessageBar
            onDismiss={() => setImportError(null)}
            title={t('backupRestore.import.error')}
          >
            {importError.message}
            {importError.details && (
              <Text block size={200} className="text-fui-fg2 font-mono">{importError.details}</Text>
            )}
          </OutcomeMessageBar>
        )}
      </div>

      <input
        ref={fileInputRef}
        type="file"
        accept=".json"
        className="hidden"
        onChange={handleFileSelect}
      />

      {confirmDialog.invocation && <ConfirmDialog
        open={confirmDialog.isOpen}
        actionLabel={t('backupRestore.import.button')}
        actionIntent="primary"
        busy={importing}
        key={confirmDialog.invocation.key}
        message={t('backupRestore.confirmMessage')}
        onConfirm={() => {
          confirmDialog.close();
          void doImport();
        }}
        onOpenChange={open => { if (!open) confirmDialog.close(); }}
        title={t('backupRestore.confirmTitle')}
      />}
    </section>
  );
}
