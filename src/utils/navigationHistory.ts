export type AppTab = 'home' | 'discover' | 'library' | 'schedule' | 'downloads' | 'whisper';

export type NavHistoryKind = 'tab' | 'related' | 'discover-return' | 'detail-return';

export interface NavHistoryEntry<TDetail = unknown> {
  kind: NavHistoryKind;
  tab: AppTab;
  detailSource: TDetail | null;
  sourceAnimeTitle?: string;
}

export const MAX_NAV_HISTORY = 25;

export function pushNavHistory<TDetail>(
  stack: NavHistoryEntry<TDetail>[],
  entry: NavHistoryEntry<TDetail>,
  isSameDetail?: (a: TDetail, b: TDetail) => boolean
): NavHistoryEntry<TDetail>[] {
  const prev = stack[stack.length - 1];
  if (prev && prev.kind === entry.kind && prev.tab === entry.tab) {
    if (prev.detailSource == null && entry.detailSource == null) {
      return stack;
    }
    if (
      prev.detailSource != null &&
      entry.detailSource != null &&
      isSameDetail?.(prev.detailSource, entry.detailSource)
    ) {
      return stack;
    }
  }
  const next = [...stack, entry];
  return next.length > MAX_NAV_HISTORY ? next.slice(-MAX_NAV_HISTORY) : next;
}

export function clearNavHistoryForTabSwitch<TDetail>(
  stack: NavHistoryEntry<TDetail>[],
  fromTab: AppTab,
  toTab: AppTab
): NavHistoryEntry<TDetail>[] {
  if (toTab === 'home') {
    return [];
  }
  const trimmed = [...stack];
  while (trimmed.length > 0 && trimmed[trimmed.length - 1].kind !== 'tab') {
    trimmed.pop();
  }
  if (fromTab === toTab) {
    return trimmed;
  }
  return pushNavHistory(trimmed, {
    kind: 'tab',
    tab: fromTab,
    detailSource: null,
  });
}

export function popNavHistoryForDetailClose<TDetail>(
  stack: NavHistoryEntry<TDetail>[]
): { nextStack: NavHistoryEntry<TDetail>[]; restore: NavHistoryEntry<TDetail> | null } {
  if (stack.length === 0) {
    return { nextStack: stack, restore: null };
  }
  const top = stack[stack.length - 1];
  if (top.kind === 'related') {
    return { nextStack: stack.slice(0, -1), restore: top };
  }
  return { nextStack: stack, restore: null };
}

export function popNavHistoryForTabBack<TDetail>(
  stack: NavHistoryEntry<TDetail>[]
): { nextStack: NavHistoryEntry<TDetail>[]; restore: NavHistoryEntry<TDetail> | null } {
  if (stack.length === 0) {
    return { nextStack: stack, restore: null };
  }
  const top = stack[stack.length - 1];
  return { nextStack: stack.slice(0, -1), restore: top };
}

export function getDiscoverBackTargetLabel<TDetail>(
  stack: NavHistoryEntry<TDetail>[],
  currentTab: AppTab
): string | null {
  if (currentTab !== 'discover' || stack.length === 0) {
    return null;
  }
  const top = stack[stack.length - 1];
  if (top.kind !== 'discover-return') {
    return null;
  }
  const label = typeof top.sourceAnimeTitle === 'string' ? top.sourceAnimeTitle.trim() : '';
  return label ? label : null;
}
