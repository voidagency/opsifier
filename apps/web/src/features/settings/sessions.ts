import { queryOptions } from "@tanstack/react-query";
import { authApi } from "../auth/session";

/** Where the account is signed in. Refetched when the page opens: phones come and go. */
export const sessionsQuery = queryOptions({
  queryKey: ["auth", "sessions"] as const,
  queryFn: () => authApi.sessions(),
  staleTime: 0,
});

/** The browser and system a user agent names, when they can be told. Detail beyond that is noise. */
export function describeBrowser(userAgent: string | null): { browser: string | null; system: string | null } {
  const agent = userAgent ?? "";
  const browser = /\bEdg(?:e|A|iOS)?\//.test(agent)
    ? "Edge"
    : /\bOPR\//.test(agent)
      ? "Opera"
      : /\b(?:Firefox|FxiOS)\//.test(agent)
        ? "Firefox"
        : /\b(?:Chrome|CriOS)\//.test(agent)
          ? "Chrome"
          : /\bVersion\/[\d.]+.*\bSafari\//.test(agent)
            ? "Safari"
            : null;
  const system = /\b(?:iPhone|iPad|iPod)\b/.test(agent)
    ? "iOS"
    : /\bAndroid\b/.test(agent)
      ? "Android"
      : /\bCrOS\b/.test(agent)
        ? "ChromeOS"
        : /\b(?:Macintosh|Mac OS X)\b/.test(agent)
          ? "macOS"
          : /\bWindows\b/.test(agent)
            ? "Windows"
            : /\bLinux\b/.test(agent)
              ? "Linux"
              : null;
  return { browser, system };
}
