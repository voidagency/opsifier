import type { Feature } from "../../core/context";
import { startAlerts, stopAlerts } from "./service";

export const feature: Feature = {
  boot(deps) {
    const { environment, link, demo } = deps.config;
    // A node has no channel of its own: its panel asks how it is, and tells people.
    if (environment !== "test" && link === null && demo === null) {
      startAlerts(deps);
    }
  },

  shutdown: stopAlerts,

  register() {},
};
