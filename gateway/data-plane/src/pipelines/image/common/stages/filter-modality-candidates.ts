import type { GatewayServices } from '../../../common/index.ts';
import type { ImageTargetPicker } from '../target.ts';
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
} from '@floway-dev/upstream';

// Reusable modality filter for multimodal chat protocols that accept both
// `chat` and `image` candidates:
// - When the inbound request does not ask for image output, retain only `chat`
//   candidates so text turns never dispatch to an image-only model.
// - When the inbound request asks for image output, retain candidates accepted
//   by the protocol's image generation or edit picker.
export const createFilterImageModalityCandidatesStage = <Op extends ProtocolOp>(
  op: Op,
  options: {
    readonly wantsImageOutput: (payload: ProtocolOpMap[Op]['request']['payload']) => boolean;
    readonly hasInputImages: (payload: ProtocolOpMap[Op]['request']['payload']) => boolean;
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
        const chatOnly = req.candidates.filter(candidate => candidate.model.kind === 'chat');
        if (chatOnly.length === 0) {
          scope.services.dump?.error('gateway');
          const modelId = req.candidates[0]?.model.id ?? 'requested model';
          return { response: options.imageOnlyModelError(modelId) };
        }
        return await scope.next(chatOnly.length === req.candidates.length ? req : { ...req, candidates: chatOnly });
      }

      const needsEdit = options.hasInputImages(req.payload);
      const picker = needsEdit ? options.editPicker : options.generationPicker;
      const imageCapable = req.candidates.filter(candidate => picker.canServe(candidate.model));

      if (imageCapable.length === 0) {
        scope.services.dump?.error('gateway');
        const modelId = req.candidates[0]?.model.id ?? 'requested model';
        return { response: options.unsupportedImageModalityError(modelId, needsEdit) };
      }

      return await scope.next(imageCapable.length === req.candidates.length ? req : { ...req, candidates: imageCapable });
    },
  });
