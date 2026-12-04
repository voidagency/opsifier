import { useFocusEffect } from "expo-router";
import { useCallback, useState } from "react";
import { usePalette } from "./theme";

/** The headers of every stack, in the panel's colours. */
export function useStackOptions() {
  const palette = usePalette();
  return {
    headerStyle: { backgroundColor: palette.bg },
    headerTintColor: palette.accent,
    headerTitleStyle: { color: palette.ink },
    headerShadowVisible: false,
    headerBackButtonDisplayMode: "minimal" as const,
    contentStyle: { backgroundColor: palette.bg },
  };
}

/** Whether this screen is the one on display: polling stops on the others. */
export function useScreenFocused(): boolean {
  const [focused, setFocused] = useState(false);
  useFocusEffect(
    useCallback(() => {
      setFocused(true);
      return () => setFocused(false);
    }, []),
  );
  return focused;
}

export const routes = {
  server: (server: string) => ({ pathname: "/[server]", params: { server } }) as const,
  service: (server: string, project: string, service: string) =>
    ({ pathname: "/[server]/service/[project]/[service]", params: { server, project, service } }) as const,
  logs: (server: string, project: string, service: string) =>
    ({
      pathname: "/[server]/service/[project]/[service]/logs",
      params: { server, project, service },
    }) as const,
  action: (server: string, id: string) =>
    ({ pathname: "/[server]/action/[id]", params: { server, id } }) as const,
  activity: (server: string) => ({ pathname: "/[server]/activity", params: { server } }) as const,
};
