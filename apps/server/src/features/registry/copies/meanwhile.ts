import { moveActionType } from "@opsifier/contract";
import type { AppDeps } from "../../../core/context";
import { registrySwitching } from "../record";
import { type Listed, listedAt } from "./servers";
import { isOpen, listSwitches, type StoredSwitch } from "./switches";

/**
 * While a copy is taking the place of its original, neither of the two goes anywhere, or away, and neither
 * does what holds it: until it is known which of them has the place, each may be the only one with all of it.
 */
export function switchAmong(
  deps: Pick<AppDeps, "db">,
  isIt: (registry: Listed) => boolean,
): StoredSwitch | undefined {
  return listSwitches(deps.db).find(
    (one) =>
      isOpen(one) &&
      [one.from, one.to].some(({ id }) => {
        const registry = listedAt(deps, id);
        return registry !== null && isIt(registry);
      }),
  );
}

export function assertNotSwitching(deps: Pick<AppDeps, "db">, isIt: (registry: Listed) => boolean): void {
  const one = switchAmong(deps, isIt);
  if (one !== undefined) {
    throw registrySwitching(one.from.project, one.from.service);
  }
}

/** Whoever or whatever asks for it on this server: somebody, a program, or the date a project ends on. */
export function refuseMeanwhile(deps: AppDeps): void {
  deps.actions.refuseWith(({ type, projectName, serviceName }) => {
    if (type !== moveActionType && type !== "service.destroy") {
      return null;
    }
    const one = switchAmong(
      deps,
      ({ target }) =>
        target.projectName === projectName && (type === moveActionType || target.serviceName === serviceName),
    );
    return one === undefined ? null : registrySwitching(one.from.project, one.from.service);
  });
}
