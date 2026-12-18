import type { AppDeps } from "../../core/context";
import { capacityGateState } from "../project-expiry/capacity";

/**
 * Why heavy work should wait now: the server's memory at or above the capacity limit. A figure that
 * nobody could read holds nothing back.
 */
export function memoryRefusal(deps: AppDeps): string | null {
  const { settings, readings } = capacityGateState(deps);
  const percent = readings.memoryPercent;
  if (percent === null || percent < settings.memoryPercent) {
    return null;
  }
  return `The server's memory is at ${Math.round(percent)}% (limit ${settings.memoryPercent}%).`;
}

/** Memory can change while queued behind a deployment or another image scan. */
export function assertScanCapacity(deps: AppDeps): void {
  const refusal = memoryRefusal(deps);
  if (refusal !== null) {
    throw new Error(`${refusal} Try again when memory use drops.`);
  }
}
