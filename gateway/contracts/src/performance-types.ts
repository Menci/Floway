import type { TelemetryOverviewSnapshot } from './telemetry-overview-types.ts';
import type { PerformanceTelemetryContext } from './telemetry.ts';

export type PerformanceMetric = 'ttft_ms' | 'tpot_us';

export interface PerformanceDimensions extends PerformanceTelemetryContext {
  hour: string;
}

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

export interface PerformanceTelemetryRecord extends PerformanceDimensions {
  requests: number;
  ttftSamplesOk: number;
  errorsWithOutput: number;
  errorsNoOutput: number;
  neutral: number;
  tpotSamples: number;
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
