import type { TelemetryOverviewSnapshot } from './telemetry-overview-types.ts';
import type { PerformanceTelemetryContext } from './telemetry.ts';

// `ttft_ms` is time to first token in milliseconds; `tpot_us` is time per
// output token in microseconds.
export type PerformanceMetric = 'ttft_ms' | 'tpot_us';

// A performance-summary row is a `PerformanceTelemetryContext` (the gateway
// metering identity the recorder threads through the request) plus the
// aggregation bucket. Keeping the shape a strict extension guarantees a
// context can be spread into a dimensions object without repeating field
// names or drifting them out of sync.
export interface PerformanceDimensions extends PerformanceTelemetryContext {
  hour: string;              // 'YYYY-MM-DDTHH'
}

// TPOT is measurable only when at least two output tokens are reported; the
// caller (recordPerformance) enforces that gate before setting `tpotUs`. A
// TTFT-only sample omits it entirely.
//
// `success` discriminates a healthy TTFT sample from a partial-output failure
// — the stream produced enough to yield a real TTFT (and possibly TPOT)
// sample before failing. The repo routes the row to `ttft_samples_ok` when
// success is true, or `errors_with_output` when false, so the counter
// partition stays disjoint by construction.
export interface PerformanceSample extends PerformanceDimensions {
  ttftMs: number;
  tpotUs?: number;
  success: boolean;
}

export interface PerformanceBucketRow {
  metric: PerformanceMetric;
  lower: number;
  upper: number | null;
  count: number;
}

// Partition-first counters — exactly one of the four counters bumps per
// request, and their sum equals `requests`. `tpotSamples` is orthogonal (a
// subset of `ttftSamplesOk + errorsWithOutput` where the stream produced
// at least two output tokens). Display-friendly totals derive at
// aggregation time:
//   ttftSamples = ttftSamplesOk + errorsWithOutput
//   errors      = errorsWithOutput + errorsNoOutput
export interface PerformanceTelemetryRecord extends PerformanceDimensions {
  requests: number;
  ttftSamplesOk: number;      // successful streams with a TTFT stamp
  errorsWithOutput: number;   // failures that streamed at least one token (carry a TTFT sample)
  errorsNoOutput: number;     // pre-stream / usage-never-arrived failures
  neutral: number;            // successes with no TTFT (non-chat / no upstream call / no first-token frame)
  tpotSamples: number;        // subset of TTFT-carrying rows with a measurable inter-token interval
  ttftMsSum: number;
  tpotUsSum: number;
  buckets: readonly PerformanceBucketRow[];
}

export type PerformanceGroupBy = 'none' | 'keyId' | 'userId' | 'model' | 'upstream' | 'operation' | 'runtimeLocation';
export type PerformanceOverviewGroupBy = Exclude<PerformanceGroupBy, 'none'>;
export type PerformanceOverviewAxis = PerformanceGroupBy | 'series';

export interface PerformanceDisplayRecord {
  bucket: string;
  group: string;
  requests: number;
  errors: number;
  ttftSamples: number;
  tpotSamples: number;
  neutral: number;
  ttftMsP50: number | null;
  ttftMsP95: number | null;
  ttftMsP99: number | null;
  tpotUsP50: number | null;
  tpotUsP95: number | null;
  tpotUsP99: number | null;
}

export interface PerformanceOverviewFilters {
  keyIds: readonly string[];
  userIds: readonly number[];
  models: readonly string[];
  upstreams: readonly string[];
  operations: readonly string[];
  runtimeLocations: readonly string[];
}

export interface PerformanceOverviewResult {
  series: PerformanceDisplayRecord[];
  axes: Record<PerformanceGroupBy, PerformanceDisplayRecord[]>;
  dimensionValues: {
    models: string[];
    upstreams: string[];
    operations: string[];
    runtimeLocations: string[];
    userIds: number[];
    keyIds: string[];
  };
}

export interface PerformanceSliceRecord extends Pick<PerformanceDisplayRecord, 'group' | 'requests' | 'errors' | 'ttftSamples' | 'tpotSamples' | 'neutral'> {
  buckets: PerformanceBucketRow[];
}

export interface PerformanceQuerySlice {
  firstHour: string;
  lastHour: string;
  rows: PerformanceSliceRecord[];
  total?: PerformanceSliceRecord;
  dimensionValues: PerformanceOverviewResult['dimensionValues'];
}

export interface PerformanceSliceRow extends Omit<PerformanceSliceRecord, 'buckets'> {
  ttft: [edge: number, count: number][];
  tpot: [edge: number, count: number][];
}

export interface PerformanceSlice {
  bucket: string;
  start: string;
  end: string;
  rows: PerformanceSliceRow[];
  total?: PerformanceSliceRow;
  dimensionValues: PerformanceOverviewResult['dimensionValues'];
}

export interface PerformanceSlicesResponse extends TelemetryOverviewSnapshot<PerformanceSlice> {
  edges: Record<PerformanceMetric, [lower: number, upper: number | null][]>;
  globalSummary?: PerformanceDisplayRecord | null;
}
