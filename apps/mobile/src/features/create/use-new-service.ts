import type { ServiceRef } from "@opsifier/client";
import { MAIN_NODE, resourceName, type SaveSourceRequest } from "@opsifier/contract";
import { useRouter } from "expo-router";
import { useI18n } from "../../i18n/I18nProvider";
import { useServer } from "../../state/ServerContext";
import { useCall } from "../../state/use-server-query";
import { routes } from "../../ui/navigation";

export const isServiceName = (name: string): boolean => resourceName.safeParse(name).success;

/** A name the panel takes, made from a repository's or an image's: `ghcr.io/Owner/My.App:1` → `my-app`. */
export function nameFrom(reference: string): string {
  const last = reference.trim().split("/").at(-1) ?? "";
  const bare = last.split("@")[0]?.split(":")[0] ?? "";
  return bare
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^[^a-z0-9]+|[^a-z0-9]+$/g, "")
    .slice(0, 40);
}

/** The panel is only told of a server when it isn't its own. */
export const nodeOf = (server: string): string | undefined => (server === MAIN_NODE ? undefined : server);

export interface NewApp {
  target: ServiceRef;
  source: SaveSourceRequest;
  server: string;
  deploy: boolean;
}

/** Adds an app with its source, deploys it when asked, then shows it. */
export function useNewApp(onDone: () => void) {
  const { t } = useI18n();
  const { server } = useServer();
  const router = useRouter();
  return useCall(
    async (api, app: NewApp) => {
      await api.defineService(app.target, app.source, nodeOf(app.server));
      // The service is there from here on: a deployment that can't start is said on its own screen.
      return app.deploy ? await api.deploy(app.target, { force: false }).catch(() => null) : null;
    },
    {
      refresh: [["projects"], ["project"]],
      done: (_entry, app) => t("create.added", { name: app.target.service }),
      onDone: (_entry, { target }) => {
        onDone();
        router.replace(routes.service(server.id, target.project, target.service));
      },
    },
  );
}
