import type { Feature } from "../../core/context";
import { startKeepingServices, stopKeepingServices } from "./service";

export const feature: Feature = {
  boot(deps) {
    const { environment, demo } = deps.config;
    // A node sees to its own services, whether its panel can reach it or not.
    if (environment !== "test" && demo === null) {
      startKeepingServices(deps);
    }
  },

  shutdown: stopKeepingServices,

  register() {},
};
