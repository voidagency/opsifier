import type { Feature } from "../../core/context";
import { emulatorsOf } from "./emulators";

/** Programs made for another processor than the server's: see `docs/NODES.md`. */
export const feature: Feature = {
  register() {},
  async ready(deps) {
    emulatorsOf(deps).boot();
  },
  async shutdown(deps) {
    emulatorsOf(deps).shutdown();
  },
};
