import type { VulnerabilitySeverity } from "@opsifier/contract";
import { Redactor } from "../../../core/tools/redact";
import { readableLine } from "../../box/workspace-run";

/**
 * Everything read here was written by programs running in somebody's workspace, so each text is cleaned and
 * cut short before it is kept, and only web links are.
 */

const MAX_REASON_CHARS = 1500;
const MAX_REASON_LINES = 16;
const MAX_LINK_CHARS = 2000;

const redactor = new Redactor();

/** A short text on one line, or null when there is nothing in it. */
export function clip(value: unknown, max: number): string | null {
  if (typeof value !== "string") {
    return null;
  }
  const text = redactor.apply(readableLine(value.replace(/\s+/g, " ").trim()));
  if (text === "") {
    return null;
  }
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

/** What a program gave as its reasons, kept as lines. Null when it gave none. */
export function reasonOf(lines: readonly string[]): string | null {
  const kept = lines.map((line) => redactor.apply(readableLine(line))).filter((line) => line.trim() !== "");
  // Indented under their first line, they are still indented under it without what all of them share.
  const margin = Math.min(...kept.map((line) => line.length - line.trimStart().length));
  const text = kept
    .slice(0, MAX_REASON_LINES)
    .map((line) => line.slice(margin))
    .join("\n");
  if (text === "") {
    return null;
  }
  return text.length > MAX_REASON_CHARS ? `${text.slice(0, MAX_REASON_CHARS - 1)}…` : text;
}

export function webLink(value: unknown): string | null {
  if (typeof value !== "string" || value.length > MAX_LINK_CHARS) {
    return null;
  }
  try {
    const url = new URL(value);
    const web = url.protocol === "https:" || url.protocol === "http:";
    return web && url.username === "" && url.password === "" ? url.toString() : null;
  } catch {
    return null;
  }
}

const SEVERITIES: Readonly<Record<string, VulnerabilitySeverity>> = {
  critical: "critical",
  high: "high",
  moderate: "medium",
  medium: "medium",
  low: "low",
  info: "low",
};

export const severityOf = (value: unknown): VulnerabilitySeverity =>
  (typeof value === "string" ? SEVERITIES[value.toLowerCase()] : undefined) ?? "unknown";

/** The JSON a program printed, past any line it put in front of it. Undefined when there is none. */
export function jsonIn(output: string): unknown {
  const starts = [0, output.search(/^\s*[[{]/m)];
  for (const start of starts) {
    if (start !== -1) {
      try {
        return JSON.parse(output.slice(start));
      } catch {
        // Not from here.
      }
    }
  }
  return undefined;
}
