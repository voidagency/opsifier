import { useFocusEffect } from "expo-router";
import { useCallback, useState } from "react";
import { useColorScheme } from "react-native";
import { usePalette } from "./theme";

/** The headers of every stack, in the panel's colours. */
export function useStackOptions() {
  const palette = usePalette();
  const dark = useColorScheme() === "dark";
  return {
    // Said rather than left to the system, which goes by what lies under the bar: a white page in the
    // Studio's preview turned the clock black on the dark theme.
    statusBarStyle: dark ? ("light" as const) : ("dark" as const),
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
  project: (server: string, project: string) =>
    ({ pathname: "/[server]/project/[project]", params: { server, project } }) as const,
  /** One page of a project, by its key in `PROJECT_PAGES`. */
  projectPage: (server: string, project: string, page: string) =>
    ({ pathname: "/[server]/project/[project]/[page]", params: { server, project, page } }) as const,
  /** Where a service is added: to `project` when it is given, to the one chosen there otherwise. */
  create: (server: string, project?: string) =>
    ({
      pathname: "/[server]/create",
      params: project === undefined ? { server } : { server, project },
    }) as const,
  /** One page about the panel, by its key in `SERVER_PAGES`: of another server than its own with `node`. */
  serverPage: (server: string, page: string, node?: string) =>
    ({
      pathname: "/[server]/panel/[page]",
      params: node === undefined ? { server, page } : { server, page, node },
    }) as const,
  service: (server: string, project: string, service: string) =>
    ({ pathname: "/[server]/service/[project]/[service]", params: { server, project, service } }) as const,
  /** One page of a service, by its key in `SERVICE_PAGES`. */
  servicePage: (server: string, project: string, service: string, page: string) =>
    ({
      pathname: "/[server]/service/[project]/[service]/[page]",
      params: { server, project, service, page },
    }) as const,
  logs: (server: string, project: string, service: string) =>
    ({
      pathname: "/[server]/service/[project]/[service]/logs",
      params: { server, project, service },
    }) as const,
  studio: (server: string, project: string, service: string) =>
    ({ pathname: "/[server]/studio/[project]/[service]", params: { server, project, service } }) as const,
  action: (server: string, id: string) =>
    ({ pathname: "/[server]/action/[id]", params: { server, id } }) as const,
  /** What a program asked a person for: where it is read and answered. */
  approval: (server: string, id: string) =>
    ({ pathname: "/[server]/approval/[id]", params: { server, id } }) as const,
  activity: (server: string) => ({ pathname: "/[server]/activity", params: { server } }) as const,
};
