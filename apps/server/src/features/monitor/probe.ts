import { statfs } from "node:fs/promises";
import { cpus, freemem, loadavg, totalmem } from "node:os";
import type { MetricOrigin } from "@opsifier/contract";
import type { AppDeps } from "../../core/context";

export interface CpuTimes {
  idle: number;
  total: number;
}

/** What its processors have done since the machine started. Null when it can't be told. */
export function cpuTimes(): CpuTimes | null {
  try {
    const list = cpus();
    if (list.length === 0) {
      return null;
    }
    let idle = 0;
    let total = 0;
    for (const { times } of list) {
      idle += times.idle;
      total += times.user + times.nice + times.sys + times.idle + times.irq;
    }
    return { idle, total };
  } catch {
    return null;
  }
}

/** How busy they were between two such readings. Null when no time went by. */
export const busyPercent = (previous: CpuTimes | null, now: CpuTimes | null): number | null =>
  now !== null && previous !== null && now.total > previous.total
    ? Math.min(100, Math.max(0, (1 - (now.idle - previous.idle) / (now.total - previous.total)) * 100))
    : null;

export interface HostReading {
  cpuPercent: number | null;
  cores: number | null;
  load: [number, number, number] | null;
  memoryUsed: number | null;
  memoryTotal: number | null;
  diskUsed: number | null;
  diskTotal: number | null;
}

/** What reads the server's own figures, or stands in for them. */
export interface HostReader {
  read(): Promise<HostReading>;
}

/** The real machine's figures, except in a demonstration, which shows a simulated server instead. */
export function hostProbeFor(deps: Pick<AppDeps, "config" | "now">): HostReader {
  return deps.config.demo === null ? new HostProbe(deps.config.dataDir) : new SimulatedHostProbe(deps.now);
}

/** Where the server's own figures come from. */
export function hostOriginOf(deps: Pick<AppDeps, "config">): MetricOrigin {
  return deps.config.demo === null ? "host" : "simulated";
}

const GIB = 1024 ** 3;

/**
 * A small server's figures for a demonstration, which must not show the machine it really runs on:
 * four cores, 8 GiB of memory and an 80 GiB disk, busier and quieter over the hour. A function of the
 * time alone, so every visitor sees the same server.
 */
export class SimulatedHostProbe implements HostReader {
  constructor(private readonly now: () => number) {}

  read(): Promise<HostReading> {
    const minutes = this.now() / 60_000;
    const swell = (1 + Math.sin(minutes / 9)) / 2;
    const ripple = (1 + Math.sin(minutes * 1.7)) / 2;
    const cpuPercent = 7 + 11 * swell + 5 * ripple;
    const cores = 4;
    const load = (cores * cpuPercent) / 100;
    return Promise.resolve({
      cpuPercent,
      cores,
      load: [load, 0.85 * load + 0.08, 0.7 * load + 0.15],
      memoryUsed: Math.round((2.8 + 0.6 * swell) * GIB),
      memoryTotal: 8 * GIB,
      diskUsed: Math.round((23.6 + 0.3 * swell) * GIB),
      diskTotal: 80 * GIB,
    });
  }
}

/** Reads the machine the panel runs on. Null for anything the platform can't tell it. */
export class HostProbe implements HostReader {
  private lastCpu: CpuTimes | null = null;

  constructor(private readonly dataDir: string) {}

  async read(): Promise<HostReading> {
    const now = cpuTimes();
    const cpuPercent = busyPercent(this.lastCpu, now);
    this.lastCpu = now;

    let cores: number | null = null;
    let load: [number, number, number] | null = null;
    try {
      cores = cpus().length || null;
      const [one = 0, five = 0, fifteen = 0] = loadavg();
      load = [one, five, fifteen];
    } catch {
      cores = null;
    }

    let memoryUsed: number | null = null;
    let memoryTotal: number | null = null;
    try {
      memoryTotal = totalmem();
      memoryUsed = memoryTotal - freemem();
    } catch {
      memoryTotal = null;
    }

    let diskUsed: number | null = null;
    let diskTotal: number | null = null;
    try {
      const fs = await statfs(this.dataDir);
      const used = Number(fs.blocks - fs.bfree) * fs.bsize;
      diskUsed = used;
      diskTotal = used + Number(fs.bavail) * fs.bsize;
    } catch {
      diskTotal = null;
    }

    return { cpuPercent, cores, load, memoryUsed, memoryTotal, diskUsed, diskTotal };
  }
}
