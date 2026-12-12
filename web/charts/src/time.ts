import { numericDateTime } from '@floway-dev/web-lib';

export const chartTickValues = <T extends { date: Date }>(buckets: T[], desired = 7): T[] => {
  if (buckets.length <= 8) return buckets;
  const count = Math.min(desired, buckets.length);
  return Array.from({ length: count }, (_, index) => buckets[Math.round(index * (buckets.length - 1) / (count - 1))]!);
};

export const formatAxisDate = numericDateTime;

export const formatCalloutTitle = (
  value: Date | number | string,
  labels: ReadonlyMap<number, string>,
  locale: string,
) => value instanceof Date
  ? labels.get(value.getTime()) ?? formatAxisDate(value)
  : typeof value === 'number' ? value.toLocaleString(locale) : value;
