import type { FileSourceStanding } from "@opsifier/contract";
import type { VisualState } from "../../ui";

export const standingStates: Record<FileSourceStanding, VisualState> = {
  "no-volume": "degraded",
  unconfirmed: "degraded",
  never: "unknown",
  "copy-failed": "failed",
  "copy-partial": "degraded",
  "copy-cancelled": "stopped",
  "copy-unfinished": "degraded",
  copied: "running",
  unread: "degraded",
  same: "running",
  differs: "stopped",
};
