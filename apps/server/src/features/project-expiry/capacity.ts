import {
  type CapacityGateSettings,
  type CapacityGateState,
  capacityGateSettings,
  defaultCapacityGate,
} from "@opsifier/contract";
import type { AppDeps } from "../../core/context";
import { AppError } from "../../core/errors";
import { findProject } from "../projects/repo";
import { getSetting, putSetting } from "../system/repo";

const SETTING_KEY = "capacity_gate";
/** A reading older than this says nothing about now, and holds nothing back. */
export const READING_FRESH_MS = 3 * 60_000;

export interface CapacityReading {
  at: number;
  memoryPercent: number | null;
  cpuPercent: number | null;
  diskPercent: number | null;
}

const readings = new WeakMap<AppDeps, CapacityReading>();

/** The sampler writes here, and so do tests. */
export function noteCapacityReading(deps: AppDeps, reading: CapacityReading): void {
  readings.set(deps, reading);
}

function freshReading(deps: AppDeps): CapacityReading | null {
  const reading = readings.get(deps);
  return reading !== undefined && deps.now() - reading.at <= READING_FRESH_MS ? reading : null;
}

/** A setting this version can't read comes back as the default rather than taking the gate away. */
export function readCapacityGate(deps: Pick<AppDeps, "db">): CapacityGateSettings {
  const parsed = capacityGateSettings.safeParse(getSetting(deps.db, SETTING_KEY));
  return parsed.success ? parsed.data : defaultCapacityGate;
}

export function saveCapacityGate(
  deps: AppDeps,
  settings: CapacityGateSettings,
  actorEmail: string | undefined,
): CapacityGateState {
  putSetting(deps.db, SETTING_KEY, settings, new Date(deps.now()));
  deps.actions.record({
    type: "server.capacity-gate",
    title: settings.enabled
      ? `Hold ephemeral projects back above ${settings.memoryPercent}% memory, ${settings.cpuPercent}% CPU or ${settings.diskPercent}% disk`
      : "Stop holding ephemeral projects back",
    actorEmail,
  });
  return capacityGateState(deps);
}

/** Why an ephemeral project would be held back now, or null. A figure nobody could read never counts. */
export function capacityRefusal(deps: AppDeps): string | null {
  const settings = readCapacityGate(deps);
  const reading = freshReading(deps);
  if (!settings.enabled || reading === null) {
    return null;
  }
  const figures: { what: string; value: number | null; limit: number }[] = [
    { what: "memory", value: reading.memoryPercent, limit: settings.memoryPercent },
    { what: "CPU", value: reading.cpuPercent, limit: settings.cpuPercent },
    { what: "disk", value: reading.diskPercent, limit: settings.diskPercent },
  ];
  const over = figures.flatMap(({ what, value, limit }) =>
    value !== null && value >= limit ? [`${what} at ${Math.round(value)}% (limit ${limit}%)`] : [],
  );
  return over.length === 0 ? null : `The server is under pressure: ${over.join(", ")}.`;
}

export function capacityGateState(deps: AppDeps): CapacityGateState {
  const reading = freshReading(deps);
  return {
    settings: readCapacityGate(deps),
    readings: {
      readAt: reading === null ? null : new Date(reading.at).toISOString(),
      memoryPercent: reading?.memoryPercent ?? null,
      cpuPercent: reading?.cpuPercent ?? null,
      diskPercent: reading?.diskPercent ?? null,
    },
    refusal: capacityRefusal(deps),
  };
}

const percent = (value: number | null) => (value === null ? "—" : `${Math.round(value)}%`);

/** Every figure and its limit go along, for a client to say it in its own language. */
function capacityExceeded(deps: AppDeps, reason: string): AppError {
  const settings = readCapacityGate(deps);
  const reading = freshReading(deps);
  return new AppError(
    409,
    "capacity_exceeded",
    `${reason} Ephemeral projects wait until it eases; permanent projects are never held back. An administrator can change the limits in Settings.`,
    undefined,
    undefined,
    {
      memory: percent(reading?.memoryPercent ?? null),
      memoryLimit: `${settings.memoryPercent}%`,
      cpu: percent(reading?.cpuPercent ?? null),
      cpuLimit: `${settings.cpuPercent}%`,
      disk: percent(reading?.diskPercent ?? null),
      diskLimit: `${settings.diskPercent}%`,
    },
  );
}

/** Before creating an ephemeral project. */
export function assertCapacityForNewEphemeral(deps: AppDeps): void {
  const reason = capacityRefusal(deps);
  if (reason !== null) {
    throw capacityExceeded(deps, reason);
  }
}

/** Before deploying in a project: only an ephemeral one is held back. */
export function assertCapacityAllows(deps: AppDeps, projectName: string): void {
  if (findProject(deps.db, projectName)?.expiresAt == null) {
    return;
  }
  assertCapacityForNewEphemeral(deps);
}
