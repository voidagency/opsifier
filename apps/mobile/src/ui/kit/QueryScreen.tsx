import type { UseQueryResult } from "@tanstack/react-query";
import type { ReactNode } from "react";
import { ErrorView, Loading, Screen } from "../components";
import { usePullRefresh } from "../pull-refresh";

/** A screen made of one answer of the panel: it waits for it, says why it did not come, and reads it again when pulled. */
export function QueryScreen<Answer>({
  query,
  also = [],
  children,
}: {
  query: UseQueryResult<Answer>;
  /** What else a pull reads again. */
  also?: readonly { refetch: () => Promise<unknown> }[];
  children: (data: Answer) => ReactNode;
}) {
  const pull = usePullRefresh(() => Promise.all([query.refetch(), ...also.map((one) => one.refetch())]));
  if (query.isPending) {
    return <Loading />;
  }
  return (
    <Screen refreshing={pull.refreshing} onRefresh={pull.onRefresh}>
      {query.data === undefined ? (
        <ErrorView error={query.error} onRetry={() => query.refetch()} />
      ) : (
        children(query.data)
      )}
    </Screen>
  );
}

/** A screen made of several answers, each shown as it comes: a pull reads them all again. */
export function PulledScreen({
  queries,
  children,
}: {
  queries: readonly { refetch: () => Promise<unknown> }[];
  children: ReactNode;
}) {
  const pull = usePullRefresh(() => Promise.all(queries.map((one) => one.refetch())));
  return (
    <Screen refreshing={pull.refreshing} onRefresh={pull.onRefresh}>
      {children}
    </Screen>
  );
}
