import { useQuery } from "@tanstack/react-query";
import { type AnyRoute, createRoute, Link, useParams } from "@tanstack/react-router";
import { useTranslation } from "react-i18next";
import { idParams } from "../../lib/route-params";
import { OutsideProgramPage } from "../outside-deliveries/OutsideProgramPage";
import { handoverQuery } from "../outside-handovers/api";
import { ChangeHandoverPage, NewHandoverPage } from "../outside-handovers/HandoverFormPage";
import { HandoverPage } from "../outside-handovers/HandoverPage";
import { HandoversPage } from "../outside-handovers/HandoversPage";
import type { CrumbControlProps } from "../services/Crumbs";
import { outsideSiteQuery } from "./api";
import { ChangeOutsideSitePage, NewOutsideSitePage } from "./OutsideSiteFormPage";
import { OutsideSitePage } from "./OutsideSitePage";
import { OutsideSitesPage } from "./OutsideSitesPage";

/** The site by its name: the address of its page only has an id. */
function SiteCrumb({ isLast }: CrumbControlProps) {
  const { t } = useTranslation("outside-sites");
  const { site } = useParams({ strict: false }) as { site: string };
  const { data } = useQuery(outsideSiteQuery(site));
  const name = data?.name ?? t("list.site");
  return isLast ? (
    <span aria-current="page" className="block truncate font-medium">
      {name}
    </span>
  ) : (
    <Link
      to="/settings/outside-sites/$site"
      params={{ site }}
      className="block truncate text-muted hover:text-ink"
    >
      {name}
    </Link>
  );
}

/** The version somebody else installs by its name, which its address doesn't have either. */
function HandoverCrumb({ isLast }: CrumbControlProps) {
  const { t } = useTranslation("outside-handovers");
  const { site, handover } = useParams({ strict: false }) as { site: string; handover: string };
  const { data } = useQuery(handoverQuery(site, handover));
  const name = data?.version ?? t("form.name");
  return isLast ? (
    <span aria-current="page" className="block truncate font-medium">
      {name}
    </span>
  ) : (
    <Link
      to="/settings/outside-sites/$site/handovers/$handover"
      params={{ site, handover }}
      className="block truncate text-muted hover:text-ink"
    >
      {name}
    </Link>
  );
}

/**
 * `/settings/outside-sites`, a page for each site, a form to add or change one, the program that puts its versions
 * online, and what is handed over to whoever installs them. Alerts link to these pages.
 */
export function createOutsideSitesRoutes<TParent extends AnyRoute>(getParentRoute: () => TParent) {
  const sitesRoute = createRoute({
    getParentRoute,
    path: "outside-sites",
    staticData: { crumb: "settingsNav.outsideSites" },
  });
  const listRoute = createRoute({
    getParentRoute: () => sitesRoute,
    path: "/",
    component: OutsideSitesPage,
  });
  const newRoute = createRoute({
    getParentRoute: () => sitesRoute,
    path: "new",
    staticData: { crumb: "settingsNav.newOutsideSite" },
    component: NewOutsideSitePage,
  });
  const handoversRoute = createRoute({
    getParentRoute: () => sitesRoute,
    path: "handovers",
    staticData: { crumb: "settingsNav.outsideHandovers" },
    component: HandoversPage,
  });
  const siteRoute = createRoute({
    getParentRoute: () => sitesRoute,
    path: "$site",
    params: idParams("site"),
    staticData: { crumbControl: SiteCrumb },
  });
  const pageRoute = createRoute({
    getParentRoute: () => siteRoute,
    path: "/",
    component: OutsideSitePage,
  });
  const changeRoute = createRoute({
    getParentRoute: () => siteRoute,
    path: "edit",
    staticData: { crumb: "settingsNav.changeOutsideSite" },
    component: ChangeOutsideSitePage,
  });
  const programRoute = createRoute({
    getParentRoute: () => siteRoute,
    path: "program",
    staticData: { crumb: "settingsNav.outsideProgram" },
    component: OutsideProgramPage,
  });
  const newHandoverRoute = createRoute({
    getParentRoute: () => siteRoute,
    path: "handovers/new",
    staticData: { crumb: "settingsNav.newOutsideHandover" },
    component: NewHandoverPage,
  });
  const handoverRoute = createRoute({
    getParentRoute: () => siteRoute,
    path: "handovers/$handover",
    params: idParams("handover"),
    staticData: { crumbControl: HandoverCrumb },
  });
  const handoverPageRoute = createRoute({
    getParentRoute: () => handoverRoute,
    path: "/",
    component: HandoverPage,
  });
  const changeHandoverRoute = createRoute({
    getParentRoute: () => handoverRoute,
    path: "edit",
    staticData: { crumb: "settingsNav.changeOutsideHandover" },
    component: ChangeHandoverPage,
  });
  return sitesRoute.addChildren([
    listRoute,
    newRoute,
    handoversRoute,
    siteRoute.addChildren([
      pageRoute,
      changeRoute,
      programRoute,
      newHandoverRoute,
      handoverRoute.addChildren([handoverPageRoute, changeHandoverRoute]),
    ]),
  ]);
}
