export const monitoringDimensionExcludedByGroup = (groupBy: string, dimension: string): boolean =>
  dimension === groupBy || (groupBy === 'userId' && dimension === 'keyId');

export const clearGroupedMonitoringFilters = <Filters extends object>(
  filters: Filters,
  groupBy: keyof Filters & string,
): Filters => Object.fromEntries(Object.entries(filters).map(([dimension, values]) => [
  dimension,
  monitoringDimensionExcludedByGroup(groupBy, dimension) ? [] : values,
])) as Filters;

interface MonitoringIdentityContext<Group extends string> {
  currentUserId: string;
  fallbackGroup: Group;
  userDimensionAvailable: boolean;
}

interface MonitoringIdentityState<Filters, Group extends string> {
  filters: Filters;
  groupBy: Group;
}

type MonitoringIdentityFilters = { userId: string[]; keyId: string[] };

const isCurrentUserOnly = (values: readonly string[], currentUserId: string): boolean =>
  values.length === 1 && values[0] === currentUserId;

const reconcileMonitoringIdentityFilters = <Filters extends MonitoringIdentityFilters>(
  filters: Filters,
  context: MonitoringIdentityContext<string>,
): Filters => {
  if (!context.userDimensionAvailable) return { ...filters, userId: [] };
  if (filters.userId.length > 0 && !isCurrentUserOnly(filters.userId, context.currentUserId)) {
    return { ...filters, keyId: [] };
  }
  if (filters.keyId.length > 0) return { ...filters, userId: [context.currentUserId] };
  return filters;
};

export const scopeMonitoringIdentity = <Filters extends MonitoringIdentityFilters, Group extends keyof Filters & string>(
  groupBy: Group,
  filters: Filters,
  context: MonitoringIdentityContext<Group>,
): MonitoringIdentityState<Filters, Group> => {
  const groupedFilters = clearGroupedMonitoringFilters(filters, groupBy);
  const scopedFilters = reconcileMonitoringIdentityFilters(groupedFilters, context) as Filters;
  if (groupBy === 'keyId') {
    return {
      groupBy,
      filters: {
        ...scopedFilters,
        userId: context.userDimensionAvailable ? [context.currentUserId] : [],
      } as Filters,
    };
  }
  if (groupBy !== 'userId' || context.userDimensionAvailable) return { groupBy, filters: scopedFilters };
  return {
    groupBy: context.fallbackGroup,
    filters: clearGroupedMonitoringFilters(scopedFilters, context.fallbackGroup),
  };
};

export const changeMonitoringGroupBy = <Filters extends MonitoringIdentityFilters, Group extends keyof Filters & string>(
  state: MonitoringIdentityState<Filters, Group>,
  groupBy: Group,
  context: MonitoringIdentityContext<Group>,
): MonitoringIdentityState<Filters, Group> => scopeMonitoringIdentity(
  groupBy,
  clearGroupedMonitoringFilters(state.filters, groupBy),
  context,
);

export const changeMonitoringFilter = <Filters extends MonitoringIdentityFilters, Group extends keyof Filters & string>(
  state: MonitoringIdentityState<Filters, Group>,
  dimension: Group,
  values: string[],
  context: MonitoringIdentityContext<Group>,
): MonitoringIdentityState<Filters, Group> => {
  const filters = { ...state.filters, [dimension]: values };
  if (dimension === 'keyId' && values.length > 0 && context.userDimensionAvailable) {
    return scopeMonitoringIdentity(state.groupBy, {
      ...filters,
      userId: [context.currentUserId],
    }, context);
  }
  if (dimension === 'userId' && !isCurrentUserOnly(values, context.currentUserId)) {
    const groupBy = state.groupBy === 'keyId' ? context.fallbackGroup : state.groupBy;
    return scopeMonitoringIdentity(groupBy, {
      ...clearGroupedMonitoringFilters(filters, groupBy),
      keyId: [],
    }, context);
  }
  return scopeMonitoringIdentity(state.groupBy, filters, context);
};
