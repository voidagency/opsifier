import {
  type CapacityGateSettings,
  type CapacityGateState,
  capacityGateSettings,
  defaultCapacityGate,
} from "@opsifier/contract";
import type { AppDeps } from "../../core/context";
import { AppError } from "../../core/errors";
import { listNodeRows } from "../nodes/repo";
import { findProject } from "../projects/repo";
import { getSetting, putSetting } from "../system/repo";

const SETTING_KEY = "capacity_gate";
/**
 * On a node: which of the projects it holds a part of have a date to go. The date itself stays on the panel,
 * which can change it while the node is out of reach.
 */
export const EPHEMERAL_SETTING = "link_ephemeral_projects";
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

/**
 * A setting this version can't read comes back as the default rather than taking the gate away. A node holds
 * nothing back until somebody turns that on there: its projects were never held to a limit nobody had chosen.
 */
export function readCapacityGate(deps: Pick<AppDeps, "db" | "config">): CapacityGateSettings {
  const stored = getSetting(deps.db, SETTING_KEY);
  const parsed = capacityGateSettings.safeParse(stored);
  if (parsed.success) {
    return parsed.data;
  }
  return { ...defaultCapacityGate, enabled: deps.config.link === null || stored !== undefined };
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

/**
 * Why an ephemeral project would be held back now, or null. A figure nobody could read never counts. `always` is for
 * what a program makes by itself, one after the other: it is held to these limits where nobody turned them on too.
 */
export function capacityRefusal(deps: AppDeps, { always = false } = {}): string | null {
  const settings = readCapacityGate(deps);
  const reading = freshReading(deps);
  if ((!settings.enabled && !always) || reading === null) {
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

/** Before something of an ephemeral project comes to this server. */
export function assertCapacityForNewEphemeral(deps: AppDeps, held: { always?: boolean } = {}): void {
  const reason = capacityRefusal(deps, held);
  if (reason !== null) {
    throw capacityExceeded(deps, reason);
  }
}

/**
 * Before creating an ephemeral project with nothing in it yet. Where its services can also go on a node, this
 * server's room is no reason to refuse: each server looks at its own when one of them comes to it.
 */
export function assertCapacityForNewProject(deps: AppDeps): void {
  if (!listNodeRows(deps.db).some((node) => node.hostKeys.length > 0 && !node.closed)) {
    assertCapacityForNewEphemeral(deps);
  }
}

/** Whether a project has a date to go. A node knows it of those that its panel tells it of. */
export function isEphemeral(deps: Pick<AppDeps, "db">, projectName: string): boolean {
  const told = getSetting(deps.db, EPHEMERAL_SETTING);
  return (
    findProject(deps.db, projectName)?.expiresAt != null ||
    (Array.isArray(told) && told.includes(projectName))
  );
}

/** Before deploying in a project: only an ephemeral one is held back. */
export function assertCapacityAllows(deps: AppDeps, projectName: string): void {
  if (isEphemeral(deps, projectName)) {
    assertCapacityForNewEphemeral(deps);
  }
}
