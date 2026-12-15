import type { GatewayServices } from '../../../common/index.ts';
import type { ImageTargetPicker } from '../../../image/common/index.ts';
import type { GatewayModelCandidate } from '@floway-dev/gateway-catalog';
import {
  defineStep,
  required,
  service,
  type Err,
} from '@floway-dev/pipeline';
import {
  PROTOCOL_OPS,
  type OperationError,
  type ProtocolError,
  type ProtocolOp,
  type ProtocolOperationResult,
  type ProtocolOpMap,
  type UpstreamModel,
} from '@floway-dev/upstream';

// Reusable modality filter for multimodal chat protocols that accept both
// `chat` and `image` candidates:
// - When the inbound request does not ask for image output, retain only
//   candidates eligible for chat dispatch (excluding `image`-kind aliases and
//   pure-image models without chat endpoints).
// - When the inbound request asks for image output, retain candidates accepted
//   by the protocol's image generation or edit picker.
export const createFilterImageModalityCandidatesStage = <Op extends ProtocolOp>(
  op: Op,
  options: {
    readonly wantsImageOutput: (payload: ProtocolOpMap[Op]['request']['payload']) => boolean;
    readonly hasInputImages: (payload: ProtocolOpMap[Op]['request']['payload']) => boolean;
    readonly canServeChat: (model: UpstreamModel) => boolean;
    readonly generationPicker: ImageTargetPicker;
    readonly editPicker: ImageTargetPicker;
    readonly imageOnlyModelError: (modelId: string) => Err<OperationError<ProtocolError<Op>>>;
    readonly unsupportedImageModalityError: (
      modelId: string,
      needsEdit: boolean,
    ) => Err<OperationError<ProtocolError<Op>>>;
  },
) =>
  defineStep({
    name: `gateway:${PROTOCOL_OPS[op].slug}:filter-modality-candidates`,
    services: service<GatewayServices>(),
    request: {
      needs: {
        candidates: required<readonly GatewayModelCandidate[]>(),
        payload: required<ProtocolOpMap[Op]['request']['payload']>(),
      },
      provides: {
        candidates: required<readonly GatewayModelCandidate[]>(),
      },
    },
    shortCircuit: {
      response: required<ProtocolOperationResult<Op>>(),
    },
    execute: async (req, scope) => {
      if (!options.wantsImageOutput(req.payload)) {
        const chatOnly = req.candidates.filter(
          candidate => candidate.aliasKind !== 'image' && options.canServeChat(candidate.model),
        );
        if (chatOnly.length === 0) {
          scope.services.dump?.error('gateway');
          return { response: options.imageOnlyModelError(req.candidates[0]!.model.id) };
        }
        return await scope.next(chatOnly.length === req.candidates.length ? req : { ...req, candidates: chatOnly });
      }

      const needsEdit = options.hasInputImages(req.payload);
      const picker = needsEdit ? options.editPicker : options.generationPicker;
      const imageCapable = req.candidates.filter(candidate => picker.canServe(candidate.model));

      if (imageCapable.length === 0) {
        scope.services.dump?.error('gateway');
        return { response: options.unsupportedImageModalityError(req.candidates[0]!.model.id, needsEdit) };
      }

      return await scope.next(imageCapable.length === req.candidates.length ? req : { ...req, candidates: imageCapable });
    },
  });
