import { Platform, useColorScheme } from "react-native";

/** The panel's own colours, light and dark, so the app and the panel read as one product. */
export const palettes = {
  light: {
    bg: "#ffffff",
    raised: "#f6f7fa",
    ink: "#16264a",
    muted: "#5b6781",
    rule: "#dfe3ec",
    accent: "#16264a",
    onAccent: "#ffffff",
    highlight: "#e3a33a",
    ok: "#1f7a6e",
    busy: "#b7791f",
    off: "#7b869c",
    bad: "#be2453",
    onBad: "#ffffff",
    wash: "rgba(22, 38, 74, 0.06)",
    logBg: "#0f1b36",
    logInk: "#dfe3ec",
    logBad: "#ff7a9c",
  },
  dark: {
    bg: "#0f1b36",
    raised: "#16264a",
    ink: "#ffffff",
    muted: "#a9b4ca",
    rule: "#2b3c63",
    accent: "#e3a33a",
    onAccent: "#16264a",
    highlight: "#e3a33a",
    ok: "#3dbfae",
    busy: "#e3a33a",
    off: "#8592ac",
    bad: "#ff7a9c",
    onBad: "#16264a",
    wash: "rgba(255, 255, 255, 0.08)",
    logBg: "#0a1428",
    logInk: "#dfe3ec",
    logBad: "#ff7a9c",
  },
} as const;

export type Palette = { [K in keyof typeof palettes.light]: string };
export type Tone = "ok" | "busy" | "bad" | "off";

export function usePalette(): Palette {
  return useColorScheme() === "dark" ? palettes.dark : palettes.light;
}

export const monoFont = Platform.select({ ios: "Menlo", android: "monospace", default: "monospace" });

export const space = { xs: 4, sm: 8, md: 12, lg: 16, xl: 24 } as const;
export const radius = 12;
