import type { FactSpace } from '@floway-dev/pipeline';
import {
  upstreamOperationFacts,
  type UpstreamOperation,
  type UpstreamRequestFacts,
  type UpstreamResponseFacts,
  type UpstreamServices,
} from '@floway-dev/upstream';

export interface CopilotRequestExtra {
  readonly 'copilot.rawModelId': string;
}

export type CopilotRequestFacts<Op extends UpstreamOperation> = UpstreamRequestFacts<Op> & CopilotRequestExtra;

const sharedCopilotOperationFacts = upstreamOperationFacts<UpstreamOperation>().extend<CopilotRequestExtra>();

export const copilotOperationFacts = <Op extends UpstreamOperation>(): FactSpace<
  CopilotRequestFacts<Op>,
  UpstreamResponseFacts<Op>,
  UpstreamServices
> => sharedCopilotOperationFacts as unknown as FactSpace<
  CopilotRequestFacts<Op>,
  UpstreamResponseFacts<Op>,
  UpstreamServices
>;
