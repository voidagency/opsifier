import type { SwitchRegistryRequest } from "@opsifier/contract";
import { nanoid } from "nanoid";
import type { ActionRow } from "../../../core/actions";
import type { AppDeps } from "../../../core/context";
import { conflict } from "../../../core/errors";
import { directVisitorsOf } from "../../direct-visitors/visitors";
import { assertSameVersion } from "../../nodes/exchange";
import { findNode } from "../../nodes/repo";
import { assertProgramMayChange } from "../../pipeline/barrier";
import { isUnderWay } from "../../project-move/repo";
import type { ServiceTarget } from "../../services/service";
import { siteRelaysOf } from "../../site-relay/panel";
import { registrySwitching } from "../record";
import { keeperOf } from "./keeper";
import { lookAround, type Placed, type ServerId } from "./servers";
import { copyAt } from "./service";
import { openSwitchOf, type StoredSwitch, saveSwitch } from "./switches";
import { abandon, REGISTRY_SWITCH_ACTION, Switching } from "./switching";

/**
 * Names that lead straight to the server of the original go on leading there, whatever this panel does. Those
 * it sent there itself it brings back first; the others are somebody's to change.
 */
async function assertComesByHere(deps: AppDeps, original: Placed, copy: Placed): Promise<void> {
  const node = original.server === null ? undefined : findNode(deps.db, original.server);
  if (node === undefined || original.server === copy.server) {
    return;
  }
  const relays = siteRelaysOf(deps);
  await relays.refresh();
  const sent = await directVisitorsOf(deps).sentAmong(node, () => true);
  const straight = original.addresses
    .map(({ host }) => host)
    .filter((host) => ["direct", "changing"].includes(relays.pathOf(node.id, { host, wildcard: false })))
    .filter((host) => !sent.includes(host));
  if (straight.length > 0) {
    throw conflict(
      "registry_leads_elsewhere",
      `${straight.join(", ")} leads straight to ${node.name}. Have it lead to this panel's server in your DNS first, then try again once that is known everywhere.`,
      undefined,
      { hosts: straight.join(", "), node: node.name },
    );
  }
}

/**
 * The switch that either registry is part of already. It goes on by itself, so nobody may start another,
 * unless the one that has the place was lost on the way: then this one takes over from it.
 */
function openAlready(
  deps: AppDeps,
  copy: string,
  original: string,
  isLost: boolean,
): StoredSwitch | undefined {
  const open = openSwitchOf(deps.db, copy) ?? openSwitchOf(deps.db, original);
  if (open !== undefined && (!isLost || isUnderWay(deps.db, open))) {
    throw registrySwitching(open.from.project, open.from.service);
  }
  return open;
}

/** Has a copy take the place of its original, in an Action. What is surely in the way of it is said at once. */
export async function startSwitch(
  deps: AppDeps,
  target: ServiceTarget,
  { confirm, withoutOriginal }: SwitchRegistryRequest,
  actorEmail: string | undefined,
): Promise<ActionRow> {
  const keeper = keeperOf(deps);
  // One that was cut short may only have waited for a server that is back.
  await keeper.takeUp();
  const around = await lookAround(deps, { known: true });
  const copy = copyAt(deps, around, target);
  const { copyOf, project, service } = copy;
  if (copyOf === null) {
    throw new Error("Only a copy has an original.");
  }
  if (confirm !== service) {
    throw conflict("confirmation_mismatch", "Type the name of the copy exactly to confirm.", {
      confirm: "Does not match the name of the copy",
    });
  }
  const paired = around.originalOf(copy.id);
  const id = paired ?? copyOf.id;
  const original = around.find(id);
  if (paired === null && original !== undefined) {
    throw conflict(
      "registry_copy_behind",
      `This panel did not make ${project}/${service} a copy of ${original.project}/${original.service}, and never brought it up to date. Make another copy.`,
    );
  }
  const from = {
    id,
    project: original?.project ?? copyOf.project,
    service: original?.service ?? copyOf.service,
  };
  const mayTake = () =>
    assertProgramMayChange(deps, { projectName: from.project, serviceName: from.service });
  mayTake();
  const isAlive = original?.answering === true;
  if (!isAlive && !withoutOriginal) {
    throw conflict(
      "registry_original_silent",
      `${from.project}/${from.service} does not answer, so what was pushed to it last may be missing in the copy. Confirm that the copy is to take its place all the same.`,
    );
  }
  if (!copy.answering) {
    throw conflict("registry_copy_silent", `${project}/${service} does not answer. Start it first.`);
  }
  if (isAlive && copyOf.progress.currentAt === null) {
    throw conflict(
      "registry_copy_behind",
      `${project}/${service} never had everything ${from.project}/${from.service} has. Wait until it is up to date.`,
    );
  }
  const servers: ServerId[] = [copy.server, ...(isAlive ? [original.server] : [])];
  for (const server of servers) {
    const node = server === null ? undefined : findNode(deps.db, server);
    if (node !== undefined) {
      assertSameVersion(deps, node);
    }
  }
  if (isAlive) {
    await assertComesByHere(deps, original, copy);
  }

  const isThisOne = (open: StoredSwitch | undefined): boolean =>
    open?.to.id === copy.id && open.from.id === id && open.step !== "promote" && open.step !== "admit";
  const stuck = openAlready(deps, copy.id, id, !isAlive);
  if (stuck !== undefined && !isThisOne(stuck)) {
    await abandon(deps, stuck.id);
  }

  // Nothing may come between this and the switch being written down.
  const begun = openAlready(deps, copy.id, id, !isAlive);
  if (begun !== undefined && !isThisOne(begun)) {
    throw registrySwitching(begun.from.project, begun.from.service);
  }
  const switchId = begun?.id ?? nanoid();
  const action = deps.actions.enqueue({
    type: REGISTRY_SWITCH_ACTION,
    title: `Put ${project}/${service} in the place of ${from.project}/${from.service}`,
    projectName: project,
    serviceName: service,
    actorEmail,
    run: (ctx) => {
      mayTake();
      return new Switching(deps, keeper, switchId, ctx).run();
    },
  });
  saveSwitch(deps.db, new Date(deps.now()), {
    step: "fill",
    loser: "from",
    addresses: [],
    ...begun,
    id: switchId,
    from,
    to: { id: copy.id, project, service },
    isLost: !isAlive,
    actionId: action.id,
  });
  return action;
}
