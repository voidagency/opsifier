import { useQuery } from "@tanstack/react-query";
import { type AnyRoute, createRoute, Link, useParams } from "@tanstack/react-router";
import { useTranslation } from "react-i18next";
import { idParams } from "../../lib/route-params";
import type { CrumbControlProps } from "../services/Crumbs";
import { seriesQuery } from "./api";
import { AgainSeriesPage, NewSeriesPage } from "./SeriesFormPage";
import { SeriesListPage } from "./SeriesListPage";
import { SeriesPage } from "./SeriesPage";

/** A series by its name: the address of its page only has an id. */
function SeriesCrumb({ isLast }: CrumbControlProps) {
  const { t } = useTranslation("series");
  const { series } = useParams({ strict: false }) as { series: string };
  const { data } = useQuery(seriesQuery(series));
  const name = data?.name ?? t("list.series");
  return isLast ? (
    <span aria-current="page" className="block truncate font-medium">
      {name}
    </span>
  ) : (
    <Link
      to="/settings/series/$series"
      params={{ series }}
      className="block truncate text-muted hover:text-ink"
    >
      {name}
    </Link>
  );
}

/** `/settings/series`: those there were, a page for each, and the recipe of a new one. */
export function createSeriesRoutes<TParent extends AnyRoute>(getParentRoute: () => TParent) {
  const seriesRoute = createRoute({
    getParentRoute,
    path: "series",
    staticData: { crumb: "settingsNav.series" },
  });
  const listRoute = createRoute({
    getParentRoute: () => seriesRoute,
    path: "/",
    component: SeriesListPage,
  });
  const newRoute = createRoute({
    getParentRoute: () => seriesRoute,
    path: "new",
    staticData: { crumb: "settingsNav.newSeries" },
    component: NewSeriesPage,
  });
  const oneRoute = createRoute({
    getParentRoute: () => seriesRoute,
    path: "$series",
    params: idParams("series"),
    staticData: { crumbControl: SeriesCrumb },
  });
  const pageRoute = createRoute({
    getParentRoute: () => oneRoute,
    path: "/",
    component: SeriesPage,
  });
  const againRoute = createRoute({
    getParentRoute: () => oneRoute,
    path: "again",
    staticData: { crumb: "settingsNav.seriesAgain" },
    component: AgainSeriesPage,
  });
  return seriesRoute.addChildren([listRoute, newRoute, oneRoute.addChildren([pageRoute, againRoute])]);
}
