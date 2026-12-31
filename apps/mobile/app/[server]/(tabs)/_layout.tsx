import { Ionicons } from "@expo/vector-icons";
import { Tabs } from "expo-router";
import type { ComponentProps } from "react";
import type { ColorValue } from "react-native";
import { useWaitingApprovals } from "../../../src/features/approvals/waiting";
import { useHasStudio } from "../../../src/features/studio/queries";
import { useT } from "../../../src/i18n/I18nProvider";
import { useServer } from "../../../src/state/ServerContext";
import { palettes, usePalette } from "../../../src/ui/theme";

type IconName = ComponentProps<typeof Ionicons>["name"];

// The tab bar hands back the tints set below, which are plain strings.
const icon =
  (name: IconName) =>
  ({ color, size }: { color: ColorValue; size: number }) => (
    <Ionicons name={name} color={typeof color === "string" ? color : undefined} size={size} />
  );

export default function ServerTabs() {
  const t = useT();
  const palette = usePalette();
  const { server } = useServer();
  const hasStudio = useHasStudio();
  const waiting = useWaitingApprovals().length;
  return (
    <Tabs
      screenOptions={{
        headerStyle: { backgroundColor: palette.bg },
        headerTitleStyle: { color: palette.ink },
        headerTintColor: palette.accent,
        headerShadowVisible: false,
        tabBarStyle: { backgroundColor: palette.bg, borderTopColor: palette.rule },
        tabBarActiveTintColor: palette.accent,
        tabBarInactiveTintColor: palette.muted,
        sceneStyle: { backgroundColor: palette.bg },
      }}
    >
      <Tabs.Screen
        name="index"
        options={{
          title: t("tabs.overview"),
          headerTitle: server.host,
          tabBarIcon: icon("speedometer-outline"),
          tabBarBadge: waiting === 0 ? undefined : waiting,
          tabBarBadgeStyle: { backgroundColor: palettes.light.highlight, color: palettes.light.ink },
        }}
      />
      <Tabs.Screen
        name="projects"
        options={{ title: t("tabs.projects"), tabBarIcon: icon("layers-outline") }}
      />
      <Tabs.Screen
        name="studio"
        options={{
          title: t("studio.title"),
          tabBarIcon: icon("color-wand-outline"),
          // Only for whoever has a project there, or can add one.
          href: hasStudio ? undefined : null,
        }}
      />
      <Tabs.Screen
        name="activity"
        options={{ title: t("tabs.activity"), tabBarIcon: icon("pulse-outline") }}
      />
      <Tabs.Screen
        name="settings"
        options={{ title: t("tabs.settings"), tabBarIcon: icon("settings-outline") }}
      />
    </Tabs>
  );
}
