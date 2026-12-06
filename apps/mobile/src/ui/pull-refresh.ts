import { useState } from "react";

/**
 * The spinner of a pull to refresh. It turns while the refresh the user pulled for runs, and never
 * for what the app fetches on its own: timers, live events, coming back to the screen. Binding it to
 * a query's `isRefetching` showed it, stuck, at every one of those.
 */
export function usePullRefresh(refresh: () => Promise<unknown>): {
  refreshing: boolean;
  onRefresh: () => void;
} {
  const [refreshing, setRefreshing] = useState(false);
  const onRefresh = () => {
    if (refreshing) {
      return;
    }
    setRefreshing(true);
    refresh()
      .catch(() => undefined)
      .finally(() => setRefreshing(false));
  };
  return { refreshing, onRefresh };
}
