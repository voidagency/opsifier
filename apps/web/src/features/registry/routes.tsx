import { REGISTRY_TYPE } from "@opsifier/contract";
import type { QueryClient } from "@tanstack/react-query";
import { type AnyRoute, createRoute, notFound } from "@tanstack/react-router";
import type { ComponentType } from "react";
import { isApiError } from "../../lib/api";
import { namedParams } from "../../lib/route-params";
import { serviceQuery } from "../services/api";
import { type CrumbControlProps, ServiceCrumb } from "../services/Crumbs";
import { RegistryLayout } from "./RegistryLayout";
import { readImagesSearch } from "./search";
import { registryTabs } from "./tabs";

/** Every page of a registry, under `/projects/<project>/registry/<service>`, for the router to mount. */
export function createRegistryRoutes<TParent extends AnyRoute>(getParentRoute: () => TParent) {
  const registryRoute = createRoute({
    getParentRoute,
    path: "registry/$service",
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
      if (detail.type !== REGISTRY_TYPE) {
        throw notFound();
      }
    },
    component: RegistryLayout,
  });

  return registryRoute.addChildren(
    registryTabs.map((tab) =>
      createRoute({
        getParentRoute: () => registryRoute,
        path: tab.path,
        component: tab.component,
        validateSearch: tab.key === "images" ? readImagesSearch : undefined,
      }),
    ),
  );
}
