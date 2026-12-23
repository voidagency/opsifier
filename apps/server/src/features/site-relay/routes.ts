import type { Feature } from "../../core/context";
import { RELAY_FILE } from "../../core/proxy";
import { writeRelayFile } from "./node";
import { siteRelaysOf } from "./panel";

/** Sites on one server whose names lead to another: see `docs/NODES.md`. */
export const feature: Feature = {
  register() {},
  async boot(deps) {
    if (deps.config.link !== null) {
      await writeRelayFile(deps);
    } else {
      // Left by a server that was a node.
      await deps.proxy.removeOwnFile(RELAY_FILE);
    }
  },
  async ready(deps) {
    if (deps.config.link === null) {
      siteRelaysOf(deps).boot();
    }
  },
  async shutdown(deps) {
    await siteRelaysOf(deps).shutdown();
  },
};
