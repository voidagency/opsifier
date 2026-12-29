import type { ServiceRef } from "@opsifier/client";
import { type RedirectRule, type SaveRedirectRequest, saveRedirectRequest } from "@opsifier/contract";
import { useState } from "react";
import { useI18n } from "../../i18n/I18nProvider";
import { useCall, useMay, useServerQuery } from "../../state/use-server-query";
import { Button, Muted, Row, Section, Separator, StatusDot } from "../../ui/components";
import { SwitchRow, TextField } from "../../ui/kit/fields";
import { confirm, showMenu } from "../../ui/kit/menu";
import { QueryScreen } from "../../ui/kit/QueryScreen";
import { Rows } from "../../ui/kit/Rows";
import { Sheet } from "../../ui/kit/sheet";
import { serviceKey } from "./keys";
import { REDIRECT_EXAMPLES, redirectExample } from "./redirect-examples";

/** The rules that send visitors from one address to another. */
export function RedirectsPage({ target }: { target: ServiceRef }) {
  const { t } = useI18n();
  const may = useMay();
  const [open, setOpen] = useState<RedirectRule | "new" | null>(null);
  const redirects = useServerQuery(serviceKey("redirects", target), (api) =>
    api.pages.redirects.list(target),
  );
  return (
    <QueryScreen query={redirects}>
      {(data) => (
        <>
          <Muted>{t("pages.redirects.lead")}</Muted>
          {may("addRedirect", target.project) ? (
            <Button label={t("pages.redirects.add")} onPress={() => setOpen("new")} />
          ) : null}
          <Section>
            <Rows items={data.redirects} keyOf={(rule) => rule.id} empty={t("pages.redirects.empty")}>
              {(rule) => (
                <Row
                  title={rule.regex}
                  subtitle={`→ ${rule.replacement}\n${
                    rule.enabled
                      ? t(`pages.redirects.code.${rule.permanent ? "permanent" : "temporary"}`)
                      : t("pages.redirects.off")
                  }`}
                  left={<StatusDot tone={rule.enabled ? "ok" : "off"} />}
                  onPress={may("saveRedirect", target.project) ? () => setOpen(rule) : undefined}
                />
              )}
            </Rows>
          </Section>
          {open === null ? null : (
            <EditRedirect target={target} rule={open === "new" ? null : open} onClose={() => setOpen(null)} />
          )}
        </>
      )}
    </QueryScreen>
  );
}

function EditRedirect({
  target,
  rule,
  onClose,
}: {
  target: ServiceRef;
  rule: RedirectRule | null;
  onClose: () => void;
}) {
  const { t } = useI18n();
  const may = useMay();
  const [typed, setTyped] = useState({
    regex: rule?.regex ?? "",
    replacement: rule?.replacement ?? "",
    permanent: rule?.permanent ?? false,
    enabled: rule?.enabled ?? true,
  });
  const domains = useServerQuery(serviceKey("domains", target), (api) => api.domains(target), {
    enabled: rule === null,
  });
  const names =
    domains.data?.domains.filter((domain) => !domain.wildcard && domain.redirectTo === null) ?? [];
  const host = (names.find((domain) => domain.primary) ?? names[0])?.host ?? "example.com";
  const startFrom = () =>
    showMenu(
      t,
      REDIRECT_EXAMPLES.map((kind) => ({
        label: t(`pages.redirects.examples.${kind}`),
        icon: "arrow-redo-outline",
        onPress: () => setTyped({ ...typed, ...redirectExample(kind, host) }),
      })),
      t("pages.redirects.example"),
    );
  const checked = saveRedirectRequest.safeParse(typed);
  const wrong = (field: "regex" | "replacement") =>
    typed[field] !== "" &&
    !checked.success &&
    checked.error.issues.some((issue) => issue.path.includes(field));
  const refresh = [serviceKey("redirects", target)];
  const save = useCall(
    (api, next: SaveRedirectRequest) =>
      rule === null ? api.pages.redirects.add(target, next) : api.pages.redirects.save(target, rule.id, next),
    { refresh, done: t("pages.now"), onDone: onClose },
  );
  const remove = useCall((api, id: string) => api.pages.redirects.remove(target, id), {
    refresh,
    done: t("pages.redirects.removed"),
    onDone: onClose,
  });
  const askRemove = async () => {
    const sure = await confirm(t, {
      title: t("pages.redirects.removeTitle"),
      body: rule?.regex,
      action: t("common.delete"),
      destructive: true,
    });
    if (sure && rule !== null) {
      remove.mutate(rule.id);
    }
  };
  return (
    <Sheet
      title={t(rule === null ? "pages.redirects.add" : "pages.redirects.editTitle")}
      onClose={onClose}
      footer={
        <Button
          label={t("common.save")}
          loading={save.isPending}
          disabled={!checked.success}
          onPress={() => checked.success && save.mutate(checked.data)}
        />
      }
    >
      {rule === null ? (
        <Button label={t("pages.redirects.example")} variant="secondary" onPress={startFrom} />
      ) : null}
      <TextField
        label={t("pages.redirects.regex")}
        hint={t("pages.redirects.regexHint")}
        error={wrong("regex") ? t("pages.redirects.regexInvalid") : null}
        value={typed.regex}
        onChangeText={(regex) => setTyped({ ...typed, regex })}
        placeholder="^https://www\.example\.com/(.*)"
        mono
      />
      <TextField
        label={t("pages.redirects.replacement")}
        hint={t("pages.redirects.replacementHint")}
        error={wrong("replacement") ? t("pages.redirects.invalid") : null}
        value={typed.replacement}
        onChangeText={(replacement) => setTyped({ ...typed, replacement })}
        placeholder="https://example.com/$1"
        mono
      />
      <Section>
        <SwitchRow
          title={t("pages.redirects.permanent")}
          subtitle={t("pages.redirects.permanentHint")}
          value={typed.permanent}
          onChange={(permanent) => setTyped({ ...typed, permanent })}
        />
        <Separator />
        <SwitchRow
          title={t("pages.redirects.enabled")}
          value={typed.enabled}
          onChange={(enabled) => setTyped({ ...typed, enabled })}
        />
      </Section>
      {rule !== null && may("removeRedirect", target.project) ? (
        <Button label={t("common.delete")} variant="danger" loading={remove.isPending} onPress={askRemove} />
      ) : null}
    </Sheet>
  );
}
