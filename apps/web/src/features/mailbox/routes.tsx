import { MAILBOX_TYPE } from "@opsifier/contract";
import type { QueryClient } from "@tanstack/react-query";
import { type AnyRoute, createRoute, notFound } from "@tanstack/react-router";
import type { ComponentType } from "react";
import { isApiError } from "../../lib/api";
import { namedParams } from "../../lib/route-params";
import { serviceQuery } from "../services/api";
import { type CrumbControlProps, ServiceCrumb } from "../services/Crumbs";
import { MailboxLayout } from "./MailboxLayout";
import { readMailSearch } from "./search";
import { mailboxTabs } from "./tabs";

/** Every page of a mailbox, under `/projects/<project>/mailbox/<service>`, for the router to mount. */
export function createMailboxRoutes<TParent extends AnyRoute>(getParentRoute: () => TParent) {
  const mailboxRoute = createRoute({
    getParentRoute,
    path: "mailbox/$service",
    params: namedParams("service"),
    staticData: {
      crumbControl: ServiceCrumb as ComponentType<CrumbControlProps>,
      crumbParam: "service",
    },
    beforeLoad: async ({ context, params }) => {
      const { project, service } = params as { project: string; service: string };
      const detail = await (context as { queryClient: QueryClient }).queryClient
        .ensureQueryData(serviceQuery(project, service))
        .catch((error: unknown) => {
          throw isApiError(error) && error.status === 404 ? notFound() : error;
        });
      if (detail.type !== MAILBOX_TYPE) {
        throw notFound();
      }
    },
    component: MailboxLayout,
  });

  return mailboxRoute.addChildren(
    mailboxTabs.map((tab) =>
      createRoute({
        getParentRoute: () => mailboxRoute,
        path: tab.path,
        component: tab.component,
        validateSearch: tab.key === "overview" ? readMailSearch : undefined,
      }),
    ),
  );
}
