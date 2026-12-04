import { useQueryClient } from "@tanstack/react-query";
import { useRouter } from "expo-router";
import { Fragment } from "react";
import { useT } from "../src/i18n/I18nProvider";
import { serversKey, useServers } from "../src/state/query";
import { serverStore } from "../src/state/storage";
import { Button, Loading, Muted, Row, Screen, Section, Separator } from "../src/ui/components";
import { routes } from "../src/ui/navigation";

/** Every panel the app is signed in to, the current one first. */
export default function Servers() {
  const servers = useServers();
  const router = useRouter();
  const queryClient = useQueryClient();
  const t = useT();

  if (servers.isPending) {
    return <Loading />;
  }

  const open = async (id: string) => {
    await serverStore.touch(id);
    await queryClient.invalidateQueries({ queryKey: serversKey });
    if (router.canDismiss()) {
      router.dismissAll();
    }
    router.replace(routes.server(id));
  };

  return (
    <Screen>
      <Section>
        {(servers.data ?? []).map((server, index) => (
          <Fragment key={server.id}>
            {index > 0 ? <Separator /> : null}
            <Row
              title={server.host}
              subtitle={server.email}
              right={index === 0 ? <Muted>{t("servers.current")}</Muted> : undefined}
              onPress={() => {
                open(server.id).catch(() => undefined);
              }}
            />
          </Fragment>
        ))}
      </Section>
      <Button label={t("settings.add")} onPress={() => router.push("/add-server")} variant="secondary" />
    </Screen>
  );
}
