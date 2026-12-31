import { chatgptApi, type ChatGPTRecord } from './account';
import { ChatGPTAccountCard } from './account-card';
import { ChatGPTImportForm } from './import';
import type { UpstreamConfigSectionProps } from '@floway-dev/upstream-web';
import { OAuthAccountSection } from '@floway-dev/upstream-web/vendor';
import { callApi } from '@floway-dev/web-lib';

export function ChatGPTConfig(props: UpstreamConfigSectionProps<ChatGPTRecord>) {
  return (
    <OAuthAccountSection
      {...props}
      kind="chatgpt"
      refreshCredential={preview => callApi(() => chatgptApi.oauth.refresh.$post({ json: { record: preview as never } }))}
      renderAccount={({ liveRecord }) => <ChatGPTAccountCard readOnly={props.readOnly} record={liveRecord} />}
      renderImport={({ close, hasAccount, liveRecord, values }) => (
        <ChatGPTImportForm
          buildPreviewRecord={props.buildPreviewRecord}
          hasAccount={hasAccount}
          onImported={patch => {
            props.onPatch(patch, props.isPersisted);
            close();
          }}
          record={liveRecord}
          values={values}
        />
      )}
    />
  );
}
