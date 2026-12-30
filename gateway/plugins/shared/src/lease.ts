export type PluginLeaseRequirements = Readonly<Record<string, readonly string[]>>;

export type WithPluginLease = <T>(
  requirements: PluginLeaseRequirements,
  fn: () => Promise<T>,
) => Promise<T>;
