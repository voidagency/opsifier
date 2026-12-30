import { type AnyRoute, createRoute } from "@tanstack/react-router";
import { namedParams } from "../../lib/route-params";
import { ApprovalPage } from "./ApprovalPage";
import { ApprovalsPage } from "./ApprovalsPage";

/** `/approvals` and `/approvals/<id>`, for the router to mount in the panel's frame. */
export function createApprovalsRoutes<TParent extends AnyRoute>(getParentRoute: () => TParent) {
  const approvalsRoute = createRoute({
    getParentRoute,
    path: "approvals",
    staticData: { crumb: "nav.approvals" },
  });
  const listRoute = createRoute({
    getParentRoute: () => approvalsRoute,
    path: "/",
    component: ApprovalsPage,
  });
  const oneRoute = createRoute({
    getParentRoute: () => approvalsRoute,
    path: "$approval",
    params: namedParams("approval"),
    component: ApprovalPage,
  });
  return approvalsRoute.addChildren([listRoute, oneRoute]);
}
