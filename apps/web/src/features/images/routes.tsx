import { type AnyRoute, createRoute, Link, useParams } from "@tanstack/react-router";
import { useTranslation } from "react-i18next";
import { namedParams, routeName } from "../../lib/route-params";
import type { CrumbControlProps } from "../services/Crumbs";
import { BuildPage } from "./BuildPage";
import { BuildsTab } from "./BuildsTab";
import { ImageLayout } from "./ImageLayout";
import { ImagesPage } from "./ImagesPage";
import { NamesTab } from "./NamesTab";
import { NewImagePage } from "./NewImagePage";
import { useImageParams } from "./params";
import { SettingsTab } from "./SettingsTab";

const BUILD_NUMBER = /^[1-9][0-9]{0,8}$/;

/** The image alone: its page tells the project, and the bar is short of room. */
function ImageCrumb({ isLast }: CrumbControlProps) {
  const { project, image } = useImageParams();
  return isLast ? (
    <span aria-current="page" className="block truncate font-mono text-sm font-medium">
      {image}
    </span>
  ) : (
    <Link
      to="/images/$project/$image"
      params={{ project, image }}
      className="block truncate font-mono text-sm text-muted hover:text-ink"
    >
      {image}
    </Link>
  );
}

function BuildCrumb() {
  const { t } = useTranslation("images");
  const { number } = useParams({ strict: false }) as { number: string };
  return (
    <span aria-current="page" className="block truncate font-medium">
      {t("build.title", { number })}
    </span>
  );
}

/** `/images`, `/images/new` and `/images/<project>/<image>`, for the router to mount in the panel's frame. */
export function createImagesRoutes<TParent extends AnyRoute>(getParentRoute: () => TParent) {
  const imagesRoute = createRoute({ getParentRoute, path: "images", staticData: { crumb: "nav.images" } });
  const listRoute = createRoute({ getParentRoute: () => imagesRoute, path: "/", component: ImagesPage });
  const newRoute = createRoute({
    getParentRoute: () => imagesRoute,
    path: "new",
    staticData: { crumb: "nav.newImage" },
    component: NewImagePage,
  });
  const imageRoute = createRoute({
    getParentRoute: () => imagesRoute,
    path: "$project/$image",
    params: namedParams("project", "image"),
    staticData: { crumbControl: ImageCrumb, crumbParam: "image" },
  });
  // The pages of an image share its header. A build has its own, with its own facts.
  const sheetRoute = createRoute({
    getParentRoute: () => imageRoute,
    id: "sheet",
    component: ImageLayout,
  });
  const buildsRoute = createRoute({ getParentRoute: () => sheetRoute, path: "/", component: BuildsTab });
  const namesRoute = createRoute({ getParentRoute: () => sheetRoute, path: "names", component: NamesTab });
  const settingsRoute = createRoute({
    getParentRoute: () => sheetRoute,
    path: "settings",
    component: SettingsTab,
  });
  const buildRoute = createRoute({
    getParentRoute: () => imageRoute,
    path: "builds/$number",
    params: { parse: ({ number }: { number: string }) => ({ number: routeName(number, BUILD_NUMBER) }) },
    staticData: { crumbControl: BuildCrumb, crumbParam: "image" },
    component: BuildPage,
  });
  return imagesRoute.addChildren([
    listRoute,
    newRoute,
    imageRoute.addChildren([sheetRoute.addChildren([buildsRoute, namesRoute, settingsRoute]), buildRoute]),
  ]);
}
