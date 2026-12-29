import type { UseQueryResult } from "@tanstack/react-query";
import type { ReactNode } from "react";
import { ActivityIndicator, StyleSheet } from "react-native";
import { ErrorView } from "../components";
import { space, usePalette } from "../theme";

/** One part of a screen, or a sheet, made of one answer of the panel. */
export function QueryPart<Answer>({
  query,
  children,
}: {
  query: UseQueryResult<Answer>;
  children: (data: Answer) => ReactNode;
}) {
  const palette = usePalette();
  if (query.data !== undefined) {
    return children(query.data);
  }
  return query.isPending ? (
    <ActivityIndicator style={styles.waiting} color={palette.muted} />
  ) : (
    <ErrorView error={query.error} onRetry={() => query.refetch()} />
  );
}

const styles = StyleSheet.create({ waiting: { padding: space.xl } });
