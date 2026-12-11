import type { OpenAIErrorBody } from '../common/error.ts';

// Official Cohere v1/v2 API error envelope (`BadRequest`, `InternalServerError`,
// `ServiceUnavailableErrorBody`).
// https://github.com/cohere-ai/cohere-developer-experience/blob/22f1c6a53104c3c941605bcf8b6bbd546b3056ec/cohere-openapi.yaml
export interface CohereErrorBody {
  readonly message: string;
  readonly id?: string;
  readonly [key: string]: unknown;
}

// Floway internal-error extension mirroring OpenAI / Anthropic `provider_specific_fields`.
export interface CohereErrorBodyEx extends CohereErrorBody {
  readonly provider_specific_fields?: Record<string, unknown>;
}

// Official Jina AI Search Foundation API error envelope (`#/components/schemas/ErrorResponse`).
// https://api.jina.ai/openapi.json
export interface JinaFieldError {
  readonly field: string;
  readonly message: string;
  readonly type: string;
  readonly input?: unknown;
}

export interface JinaErrorBody {
  readonly detail: string;
  readonly code?: string | null;
  readonly request_id?: string | null;
  readonly errors?: readonly JinaFieldError[] | null;
  readonly [key: string]: unknown;
}

export interface JinaErrorBodyEx extends JinaErrorBody {
  readonly provider_specific_fields?: Record<string, unknown>;
}

// Official Voyage AI API error envelope parsed via `resp["detail"]` in `voyageai-python`.
// https://github.com/voyage-ai/voyageai-python/blob/460b08164694d4131eac7044c1f4758a8a54472b/voyageai/api_resources/api_requestor.py#L475-L478
export interface VoyageErrorBody {
  readonly detail: string;
  readonly [key: string]: unknown;
}

export interface VoyageErrorBodyEx extends VoyageErrorBody {
  readonly provider_specific_fields?: Record<string, unknown>;
}

export type RerankErrorBody =
  | CohereErrorBodyEx
  | JinaErrorBodyEx
  | VoyageErrorBodyEx
  | OpenAIErrorBody;
