import type { AppDeps } from "../../../core/context";
import { nodesOf } from "../../nodes/manager";
import { listServiceDomains } from "../../service-tabs/domains/repo";
import { requireService, writeProxyConfig } from "../../services/service";
import { siteRelaysOf } from "../../site-relay/panel";
import { dropSiteRelaysOf, listSiteRelays, saveSiteRelay } from "../../site-relay/repo";
import { keyOf } from "../record";
import type { StoredAddress } from "../spec";
import { assertFree, assignAddresses, claimOf, setAddresses } from "./addresses";
import { readPairs } from "./pairs";
import { askOf, isReady, type Listed, listedAt } from "./servers";

/**
 * The registries only one of which has the place: these, what they copy, and the other copies of that. When
 * a switch was cut short and its server is lost, this panel can still have any of them listed with it.
 */
function contendersOf(deps: AppDeps, registries: readonly Listed[]): Listed[] {
  const pairs = readPairs(deps.db);
  const originals = new Set(registries.map(({ id }) => pairs.get(id) ?? id));
  const copies = [...pairs].flatMap(([copy, original]) => (originals.has(original) ? [copy] : []));
  const ids = new Set([...registries.map(({ id }) => id), ...originals, ...copies]);
  return [...ids].flatMap((id) => listedAt(deps, id) ?? []);
}

/**
 * Has what comes to this server for these addresses go to `to`, and no more to `from`: done twice, it changes
 * nothing. With `isBack`, they return to the one that had them: on a server of its own, that one never
 * stopped answering on them. `from` is null for one that is nowhere any more.
 */
export async function passAddresses(
  deps: AppDeps,
  addresses: readonly StoredAddress[],
  { to, from, isBack }: { to: Listed; from: Listed | null; isBack: boolean },
): Promise<void> {
  const { db } = deps;
  const contenders = contendersOf(deps, from === null ? [to] : [to, from]);
  const own = new Set(contenders.map(({ target }) => keyOf(target)));
  const project = to.target.projectName;
  assertFree(deps, db, addresses, project, own);
  const isOnSameServer = from !== null && from.server === to.server;
  if (to.server === null && isOnSameServer) {
    await assignAddresses(deps, [
      { id: to.id, addresses },
      { id: from.id, addresses: [] },
    ]);
    return;
  }

  const relayed = new Map(listSiteRelays(db).map((row) => [row.host, row]));
  if (to.server !== null) {
    if (!isOnSameServer && !isBack) {
      // It hears first that these names lead here, so that it asks for no certificate for them.
      await nodesOf(deps).find(to.server)?.sync();
    }
    // One that is gone may have been on the same server as well. While that is away its own part waits: what
    // is put back there gets no address of it anyway.
    const mayHaveLost = isOnSameServer || from === null;
    if (!isBack || (mayHaveLost && isReady(deps, to.server))) {
      const registries = [
        { id: to.id, addresses: [...addresses] },
        ...(isOnSameServer ? [{ id: from.id, addresses: [] }] : []),
      ];
      await askOf(deps, to.server, "assign", { registries });
    }
    // What a node answers on is only passed on once this panel has it listed.
    await nodesOf(deps)
      .find(to.server)
      ?.refresh()
      .catch((error: unknown) => {
        if (!isBack) {
          throw error;
        }
      });
  }

  const now = new Date(deps.now());
  db.transaction((tx) => {
    assertFree(deps, tx, addresses, project, own);
    const before = from?.server === null ? from.target : null;
    const rows = before === null ? [] : listServiceDomains(tx, before.projectName, before.serviceName);
    dropSiteRelaysOf(
      tx,
      contenders.map(({ id }) => id),
    );
    if (before !== null) {
      setAddresses(tx, before, [], now);
    }
    if (to.server === null) {
      setAddresses(tx, to.target, addresses, now);
      return;
    }
    for (const address of addresses) {
      const known = relayed.get(address.host);
      // One that leads straight to a server that has both of them does not come by here.
      if (isOnSameServer && known === undefined) {
        continue;
      }
      saveSiteRelay(tx, {
        ...claimOf(address),
        https: address.https,
        serviceId: to.id,
        // The one this server's proxy asks, which is not that of the other.
        certificateResolver:
          known?.certificateResolver ??
          rows.find(({ host }) => host === address.host)?.certificateResolver ??
          null,
        moved: true,
        direct: false,
        createdAt: known?.createdAt ?? now,
      });
    }
  });

  if (to.server === null) {
    await writeProxyConfig(deps, to.target, requireService(deps, to.target).spec);
  }
  await siteRelaysOf(deps).refresh();
  if (from?.server === null) {
    await writeProxyConfig(deps, from.target, requireService(deps, from.target).spec);
  }
}
