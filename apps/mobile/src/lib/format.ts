import { en, fr } from "../i18n/messages";
import { type Language, translate } from "../i18n/translate";

const trees = { en, fr };

/** A decimal number the way each language writes it: 1.5 in English, 1,5 in French. */
function decimal(value: number, language: Language, digits: number): string {
  const fixed = value.toFixed(digits).replace(/\.0+$/, "");
  return language === "fr" ? fixed.replace(".", ",") : fixed;
}

const UNITS: Record<Language, string[]> = {
  en: ["B", "KB", "MB", "GB", "TB", "PB"],
  fr: ["o", "Ko", "Mo", "Go", "To", "Po"],
};

/** 1536 → "1.5 KB", or « 1,5 Ko » in French. Powers of 1024, as the panel shows them. */
export function formatBytes(bytes: number | null | undefined, language: Language): string | null {
  if (bytes === null || bytes === undefined || !Number.isFinite(bytes) || bytes < 0) {
    return null;
  }
  const units = UNITS[language];
  let value = bytes;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return `${decimal(value, language, value >= 100 || unit === 0 ? 0 : 1)} ${units[unit]}`;
}

/** 42.37 → "42%", « 42 % » in French. */
export function formatPercent(percent: number | null | undefined, language: Language): string | null {
  if (percent === null || percent === undefined || !Number.isFinite(percent)) {
    return null;
  }
  const rounded = Math.round(percent);
  return language === "fr" ? `${rounded} %` : `${rounded}%`;
}

/** "just now", "5 min ago", "3 h ago", "2 d ago", then the date. */
export function formatRelative(iso: string, language: Language, now: number = Date.now()): string {
  const at = Date.parse(iso);
  if (Number.isNaN(at)) {
    return iso;
  }
  const seconds = Math.max(0, Math.round((now - at) / 1000));
  const tree = trees[language];
  if (seconds < 45) {
    return translate(tree, language, "time.now");
  }
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) {
    return translate(tree, language, "time.minutes", { count: Math.max(1, minutes) });
  }
  const hours = Math.round(minutes / 60);
  if (hours < 24) {
    return translate(tree, language, "time.hours", { count: hours });
  }
  const days = Math.round(hours / 24);
  if (days < 30) {
    return translate(tree, language, "time.days", { count: days });
  }
  return formatDate(iso, language);
}

/** "in 25 min", "in 23 h": how long before something ends that lasts a day at most. */
export function formatUntil(iso: string, language: Language, now: number = Date.now()): string {
  const at = Date.parse(iso);
  if (Number.isNaN(at)) {
    return iso;
  }
  const minutes = Math.max(1, Math.round((at - now) / 60_000));
  const [key, count] = minutes < 60 ? ["inMinutes", minutes] : ["inHours", Math.round(minutes / 60)];
  return translate(trees[language], language, `time.${key}`, { count });
}

/** 12 March 2026, as the phone's language writes it. */
export function formatDate(iso: string, language: Language): string {
  const at = new Date(iso);
  if (Number.isNaN(at.getTime())) {
    return iso;
  }
  try {
    return at.toLocaleDateString(language === "fr" ? "fr-FR" : "en-GB", {
      day: "numeric",
      month: "long",
      year: "numeric",
    });
  } catch {
    return iso.slice(0, 10);
  }
}

/** A day and its hour, short enough for a line: « 30 Dec, 02:00 ». The year only when it isn't this one. */
export function formatMoment(iso: string, language: Language, now: number = Date.now()): string {
  const at = new Date(iso);
  if (Number.isNaN(at.getTime())) {
    return iso;
  }
  try {
    return at.toLocaleString(language === "fr" ? "fr-FR" : "en-GB", {
      day: "numeric",
      month: "short",
      year: at.getFullYear() === new Date(now).getFullYear() ? undefined : "numeric",
      hour: "2-digit",
      minute: "2-digit",
    });
  } catch {
    return iso.slice(0, 16).replace("T", " ");
  }
}

/** 14:03:27, in the phone's own time zone: where a log line or an event falls in the day. */
export function formatClock(iso: string | null): string {
  if (iso === null) {
    return "";
  }
  const at = new Date(iso);
  if (Number.isNaN(at.getTime())) {
    return "";
  }
  const pad = (value: number) => String(value).padStart(2, "0");
  return `${pad(at.getHours())}:${pad(at.getMinutes())}:${pad(at.getSeconds())}`;
}

/** How long something took: "42 s", "3 min 5 s", "1 h 12 min". */
export function formatDuration(milliseconds: number, language: Language): string {
  const tree = trees[language];
  const total = Math.max(0, Math.round(milliseconds / 1000));
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const seconds = total % 60;
  if (hours > 0) {
    return translate(tree, language, "time.hoursMinutes", { hours, minutes });
  }
  if (minutes > 0) {
    return translate(tree, language, "time.minutesSeconds", { minutes, seconds });
  }
  return translate(tree, language, "time.seconds", { seconds });
}

/** From the first time to the second, or to now while it is still going. */
export function elapsed(from: string | null, to: string | null, now: number = Date.now()): number | null {
  if (from === null) {
    return null;
  }
  const start = Date.parse(from);
  const end = to === null ? now : Date.parse(to);
  return Number.isNaN(start) || Number.isNaN(end) ? null : Math.max(0, end - start);
}
