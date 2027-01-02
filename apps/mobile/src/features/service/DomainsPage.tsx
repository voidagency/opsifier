import type { ServiceRef } from "@opsifier/client";
import { type DomainEntry, isValidHostname, isValidRoutePath } from "@opsifier/contract";
import * as WebBrowser from "expo-web-browser";
import { useState } from "react";
import { useI18n } from "../../i18n/I18nProvider";
import { canOpenSites } from "../../lib/sites";
import { useSystemInfo } from "../../state/system-info";
import { useCall, useMay, useServerQuery } from "../../state/use-server-query";
import { Button, Row, Section } from "../../ui/components";
import { copy } from "../../ui/kit/controls";
import { Folded, SwitchRow, TextField } from "../../ui/kit/fields";
import { Icon } from "../../ui/kit/Icon";
import { confirm, showMenu } from "../../ui/kit/menu";
import { QueryScreen } from "../../ui/kit/QueryScreen";
import { Rows } from "../../ui/kit/Rows";
import { Sheet } from "../../ui/kit/sheet";
import { usePalette } from "../../ui/theme";
import { serviceKey } from "./keys";

const nameOf = (domain: DomainEntry) => `${domain.host}${domain.path === "/" ? "" : domain.path}`;

/** The addresses that lead to a service. */
export function DomainsPage({ target }: { target: ServiceRef }) {
  const { t } = useI18n();
  const palette = usePalette();
  const may = useMay();
  const openSites = canOpenSites(useSystemInfo());
  const [adding, setAdding] = useState(false);
  const domains = useServerQuery(serviceKey("domains", target), (api) => api.domains(target));
  const refresh = [serviceKey("domains", target), serviceKey("service", target)];
  const primary = useCall((api, domain: DomainEntry) => api.primaryDomain(target, domain.id), {
    refresh,
    done: t("pages.domains.primaryDone"),
  });
  const remove = useCall((api, domain: DomainEntry) => api.removeDomain(target, domain.id), {
    refresh,
    done: t("pages.domains.removed"),
  });
  const open = (domain: DomainEntry) =>
    showMenu(
      t,
      [
        openSites
          ? {
              label: t("pages.domains.open"),
              icon: "open-outline",
              onPress: () => {
                WebBrowser.openBrowserAsync(domain.url).catch(() => undefined);
              },
            }
          : null,
        {
          label: t("pages.domains.copyUrl"),
          icon: "copy-outline",
          onPress: () => copy(domain.url, t("common.copied")),
        },
        {
          label: t("pages.domains.copyInternal"),
          icon: "git-network-outline",
          onPress: () => copy(domain.internalUrl, t("common.copied")),
        },
        !domain.primary && may("primaryDomain", target.project)
          ? {
              label: t("pages.domains.makePrimary"),
              icon: "star-outline",
              onPress: () => primary.mutate(domain),
            }
          : null,
        may("removeDomain", target.project)
          ? {
              label: t("common.delete"),
              icon: "trash-outline",
              destructive: true,
              onPress: async () => {
                const sure = await confirm(t, {
                  title: t("pages.domains.removeTitle", { host: nameOf(domain) }),
                  body: t("pages.domains.removeText"),
                  action: t("common.delete"),
                  destructive: true,
                });
                if (sure) {
                  remove.mutate(domain);
                }
              },
            }
          : null,
      ],
      nameOf(domain),
    );
  return (
    <QueryScreen query={domains}>
      {(data) => (
        <>
          {may("addDomain", target.project) ? (
            <Button label={t("pages.domains.add")} onPress={() => setAdding(true)} />
          ) : null}
          <Section>
            <Rows items={data.domains} keyOf={(domain) => domain.id} empty={t("pages.domains.empty")}>
              {(domain) => (
                <Row
                  title={nameOf(domain)}
                  subtitle={[
                    domain.primary ? t("pages.domains.primary") : null,
                    domain.redirectTo === null
                      ? t("pages.domains.toPort", { port: domain.port })
                      : t("pages.domains.sendsTo", { host: domain.redirectTo }),
                    domain.wildcard ? t("pages.domains.wildcard") : null,
                    domain.https ? null : t("pages.domains.httpOnly"),
                    domain.passwordAskedBy === undefined || domain.redirectTo !== null
                      ? null
                      : t(`pages.domains.password.${domain.passwordAskedBy ?? "nobody"}`),
                  ]
                    .filter((part) => part !== null)
                    .join(" · ")}
                  left={
                    <Icon
                      name={domain.primary ? "star" : "globe-outline"}
                      size={18}
                      color={domain.primary ? palette.accent : palette.muted}
                    />
                  }
                  onPress={() => open(domain)}
                  chevron={false}
                />
              )}
            </Rows>
          </Section>
          {adding ? (
            <AddDomain
              target={target}
              // What it listens on already, for the names it has.
              usual={data.domains.find((domain) => domain.redirectTo === null)?.port ?? 80}
              onClose={() => setAdding(false)}
            />
          ) : null}
        </>
      )}
    </QueryScreen>
  );
}

function AddDomain({ target, usual, onClose }: { target: ServiceRef; usual: number; onClose: () => void }) {
  const { t } = useI18n();
  const service = useServerQuery(serviceKey("service", target), (api) => api.service(target));
  const [host, setHost] = useState("");
  const [port, setPort] = useState(String(usual));
  const [path, setPath] = useState("/");
  const [https, setHttps] = useState(true);
  const [redirectTo, setRedirectTo] = useState("");
  const [composeService, setComposeService] = useState("");
  const compose = service.data?.type === "compose";
  const wantedHost = host.trim().toLowerCase();
  const wantedPort = Number(port.trim());
  const wantedRedirect = redirectTo.trim().toLowerCase();
  const hostWrong = wantedHost !== "" && !isValidHostname(wantedHost);
  const portWrong = !Number.isInteger(wantedPort) || wantedPort < 1 || wantedPort > 65_535;
  const pathWrong = !isValidRoutePath(path.trim());
  const redirectWrong =
    wantedRedirect !== "" && (!isValidHostname(wantedRedirect) || wantedRedirect === wantedHost);
  const add = useCall(
    (api) =>
      api.addDomain(target, {
        host: wantedHost,
        path: path.trim(),
        port: wantedPort,
        https,
        ...(wantedRedirect === "" ? {} : { redirectTo: wantedRedirect }),
        ...(compose ? { composeService: composeService.trim() } : {}),
      }),
    {
      refresh: [serviceKey("domains", target), serviceKey("service", target)],
      done: t("pages.domains.added"),
      onDone: onClose,
    },
  );
  return (
    <Sheet
      title={t("pages.domains.add")}
      onClose={onClose}
      footer={
        <Button
          label={t("common.add")}
          loading={add.isPending}
          disabled={wantedHost === "" || hostWrong || portWrong || pathWrong || redirectWrong}
          onPress={() => add.mutate(undefined)}
        />
      }
    >
      <TextField
        label={t("pages.domains.host")}
        hint={t("pages.domains.hostHint")}
        error={hostWrong ? t("pages.domains.hostInvalid") : null}
        value={host}
        onChangeText={setHost}
        keyboardType="url"
        autoFocus
      />
      <TextField
        label={t("pages.domains.port")}
        hint={t("pages.domains.portHint")}
        error={portWrong ? t("pages.domains.portInvalid") : null}
        value={port}
        onChangeText={setPort}
        keyboardType="number-pad"
      />
      {compose ? (
        <TextField
          label={t("pages.domains.composeService")}
          hint={t("pages.domains.composeServiceHint")}
          value={composeService}
          onChangeText={setComposeService}
        />
      ) : null}
      <Section>
        <SwitchRow
          title={t("pages.domains.https")}
          subtitle={t("pages.domains.httpsHint")}
          value={https}
          onChange={setHttps}
        />
      </Section>
      <Folded title={t("pages.more")}>
        <TextField
          label={t("pages.domains.path")}
          hint={t("pages.domains.pathHint")}
          error={pathWrong ? t("pages.domains.pathInvalid") : null}
          value={path}
          onChangeText={setPath}
        />
        <TextField
          label={t("pages.domains.redirect")}
          hint={t("pages.domains.redirectHint")}
          error={redirectWrong ? t("pages.domains.hostInvalid") : null}
          value={redirectTo}
          onChangeText={setRedirectTo}
          keyboardType="url"
        />
      </Folded>
    </Sheet>
  );
}
