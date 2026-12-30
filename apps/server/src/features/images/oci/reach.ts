import type { AppDeps } from "../../../core/context";
import { type Fetch, type RegistryAccount, RegistrySession } from "./client";

const simulated = new WeakMap<AppDeps, Fetch>();

/** Has these registries answer in place of the real ones, for a panel without Docker and for tests. */
export function simulateRegistries(deps: AppDeps, fetch: Fetch): void {
  simulated.set(deps, fetch);
}

export const registrySession = (
  deps: AppDeps,
  account: RegistryAccount,
  signal?: AbortSignal,
): RegistrySession =>
  new RegistrySession(account, simulated.get(deps) ?? ((url, init) => fetch(url, init)), signal);
