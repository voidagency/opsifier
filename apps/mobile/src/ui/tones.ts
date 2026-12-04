import type { ActionStatus, ServiceStatus } from "@opsifier/contract";
import type { Tone } from "./theme";

export function serviceTone(status: ServiceStatus): Tone {
  switch (status) {
    case "running":
      return "ok";
    case "starting":
    case "unknown":
      return "busy";
    case "failing":
      return "bad";
    default:
      return "off";
  }
}

export function actionTone(status: ActionStatus): Tone {
  switch (status) {
    case "succeeded":
      return "ok";
    case "queued":
    case "running":
    case "uncertain":
      return "busy";
    case "failed":
      return "bad";
    default:
      return "off";
  }
}

export const isActionFinished = (status: ActionStatus): boolean =>
  status !== "queued" && status !== "running";
