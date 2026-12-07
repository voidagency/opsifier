import type { SystemInfo } from "@opsifier/contract";

/** What the app has of a panel's own information: nothing yet, or its last answer. */
export interface SystemInfoState {
  data: Pick<SystemInfo, "simulated"> | undefined;
  isPending: boolean;
}

/**
 * Whether the app offers to open the sites of a panel's services. On a simulated panel nothing runs, so
 * their addresses lead nowhere. The links wait for the panel's answer, so that they never flash on a
 * simulated panel, and they show when that answer cannot be read.
 */
export function canOpenSites(info: SystemInfoState): boolean {
  if (info.data !== undefined) {
    return info.data.simulated !== true;
  }
  return !info.isPending;
}
