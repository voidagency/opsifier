import type { ApiApp, AppDeps } from "../../core/context";
import { linkCheckedOutcome } from "../../core/link/protocol";
import { panelOnly } from "../nodes/work";
import { findCheckedStatus } from "../service-tabs/checked-deploys/repo";
import { OUTCOME_PATH } from "./requests";

/** On a node: what its panel asks of it about what pipelines had done there. */
export function registerPipelineEngine(app: ApiApp, deps: AppDeps): void {
  app.get(`${OUTCOME_PATH}/:id`, panelOnly, (c) =>
    c.json(linkCheckedOutcome.parse({ status: findCheckedStatus(deps.db, c.req.param("id")) ?? null })),
  );
}
