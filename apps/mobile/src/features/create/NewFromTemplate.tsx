import {
  type InstallTemplateRequest,
  type LocalizedText,
  MAIN_NODE,
  requiresHostAccess,
  type TemplateDocument,
  type TemplateValue,
} from "@opsifier/contract";
import { useRouter } from "expo-router";
import { useState } from "react";
import { useI18n } from "../../i18n/I18nProvider";
import { useServer } from "../../state/ServerContext";
import { useCall, useServerQuery } from "../../state/use-server-query";
import { Banner, Button, EmptyRow, Muted, Row, Section } from "../../ui/components";
import { ChoiceRows, SearchField, SwitchRow, TextField } from "../../ui/kit/fields";
import { NameField } from "../../ui/kit/NameField";
import { QueryPart } from "../../ui/kit/QueryPart";
import { Rows } from "../../ui/kit/Rows";
import { Sheet } from "../../ui/kit/sheet";
import { routes } from "../../ui/navigation";
import { ServerField } from "./ServerField";
import { byCategory, freeName } from "./templates";
import { isServiceName, nodeOf } from "./use-new-service";

/** The ready-made apps, then what the chosen one asks before it is created. */
export function NewFromTemplate({
  project,
  taken,
  onClose,
}: {
  project: string;
  /** The names the project already uses. */
  taken: ReadonlySet<string>;
  onClose: () => void;
}) {
  const { t, language } = useI18n();
  const [words, setWords] = useState("");
  const [chosen, setChosen] = useState<TemplateDocument | null>(null);
  const catalogue = useServerQuery(["templates"], (api) => api.server.templates(), {
    staleTime: 10 * 60_000,
  });
  if (chosen !== null) {
    return (
      <Install
        project={project}
        taken={taken}
        template={chosen}
        onBack={() => setChosen(null)}
        onClose={onClose}
      />
    );
  }
  return (
    <Sheet title={t("create.template.row")} onClose={onClose}>
      <SearchField value={words} onChange={setWords} placeholder={t("create.template.search")} />
      <QueryPart query={catalogue}>
        {(data) => {
          const groups = byCategory(data.templates, words);
          return groups.length === 0 ? (
            <EmptyRow text={t("create.template.none")} />
          ) : (
            groups.map(({ category, templates }) => (
              <Section key={category} title={t(`create.template.categories.${category}`)}>
                <Rows items={templates} keyOf={(template) => template.id}>
                  {(template) => (
                    <Row
                      title={template.name}
                      subtitle={template.summary[language]}
                      onPress={() => setChosen(template)}
                    />
                  )}
                </Rows>
              </Section>
            ))
          );
        }}
      </QueryPart>
    </Sheet>
  );
}

function Install({
  project,
  taken,
  template,
  onBack,
  onClose,
}: {
  project: string;
  taken: ReadonlySet<string>;
  template: TemplateDocument;
  onBack: () => void;
  onClose: () => void;
}) {
  const { t, language } = useI18n();
  const { server: panel, identity } = useServer();
  const router = useRouter();
  const said = (text: LocalizedText) => text[language];
  const [names, setNames] = useState<Record<string, string>>(() =>
    Object.fromEntries(template.services.map((service) => [service.key, freeName(service.name, taken)])),
  );
  const [values, setValues] = useState<Record<string, TemplateValue>>(() =>
    Object.fromEntries(
      template.params.flatMap((param) => (param.default === undefined ? [] : [[param.key, param.default]])),
    ),
  );
  const [server, setServer] = useState<string>(MAIN_NODE);
  const [deploy, setDeploy] = useState(true);
  const [trusted, setTrusted] = useState(false);
  const powerful = requiresHostAccess(template);
  const refused = powerful && identity?.user?.role !== "admin";
  const missing = template.params.some(
    (param) =>
      param.required &&
      param.generate === undefined &&
      param.type !== "boolean" &&
      String(values[param.key] ?? "").trim() === "",
  );
  const add = useCall(
    async (api) => {
      const request: InstallTemplateRequest = {
        source: { type: "catalogue", id: template.id },
        services: Object.fromEntries(
          template.services.map((service) => [
            service.key,
            { name: (names[service.key] ?? service.name).trim() },
          ]),
        ),
        // What is left empty is left to the panel: a default, or a secret it makes up.
        params: Object.fromEntries(Object.entries(values).filter(([, value]) => value !== "")),
        acknowledgeHostAccess: powerful && trusted,
        node: nodeOf(server),
      };
      const install = await api.server.installTemplate(project, request);
      if (deploy) {
        await api.server.deployTemplate(project, install.id).catch(() => null);
      }
      return install;
    },
    {
      refresh: [["projects"], ["project"]],
      done: t("create.added", { name: template.name }),
      onDone: () => {
        onClose();
        router.replace(routes.project(panel.id, project));
      },
    },
  );
  const namesFit = template.services.every((service) => isServiceName((names[service.key] ?? "").trim()));
  return (
    <Sheet
      title={template.name}
      onClose={onBack}
      footer={
        <Button
          label={t("create.submit")}
          loading={add.isPending}
          disabled={!namesFit || missing || refused || (powerful && !trusted)}
          onPress={() => add.mutate(undefined)}
        />
      }
    >
      <Muted>{said(template.description)}</Muted>
      {powerful ? (
        <>
          <Banner tone="bad" text={`${t("create.template.hostTitle")}\n${t("create.template.hostText")}`} />
          <Section>
            <SwitchRow title={t("create.template.hostConfirm")} value={trusted} onChange={setTrusted} />
          </Section>
        </>
      ) : null}
      {template.params.map((param) => {
        const label = said(param.label);
        const hint =
          param.help !== undefined
            ? said(param.help)
            : param.generate !== undefined
              ? t("create.template.generated")
              : param.required
                ? undefined
                : t("create.template.optional");
        const value = values[param.key];
        const change = (next: TemplateValue) => setValues((before) => ({ ...before, [param.key]: next }));
        if (param.type === "boolean") {
          return (
            <Section key={param.key}>
              <SwitchRow title={label} subtitle={hint} value={value === true} onChange={change} />
            </Section>
          );
        }
        if (param.type === "select") {
          return (
            <Section key={param.key} title={label} footer={hint}>
              <ChoiceRows
                options={(param.options ?? []).map((option) => ({
                  value: option.value,
                  label: said(option.label),
                }))}
                value={String(value ?? "")}
                onChange={change}
              />
            </Section>
          );
        }
        return (
          <TextField
            key={param.key}
            label={label}
            hint={hint}
            value={String(value ?? "")}
            onChangeText={(text) =>
              change(param.type === "number" && /^\d+$/.test(text) ? Number(text) : text)
            }
            secureTextEntry={param.type === "secret"}
            keyboardType={
              param.type === "number"
                ? "number-pad"
                : param.type === "email"
                  ? "email-address"
                  : param.type === "url"
                    ? "url"
                    : "default"
            }
          />
        );
      })}
      {template.services.map((service) => (
        <NameField
          key={service.key}
          of="service"
          label={`${t("create.name")} · ${t(`create.template.kinds.${service.kind}`)}`}
          value={names[service.key] ?? ""}
          onChange={(text) => setNames((before) => ({ ...before, [service.key]: text }))}
        />
      ))}
      <ServerField value={server} onChange={setServer} />
      <Section>
        <SwitchRow title={t("create.deployNow")} value={deploy} onChange={setDeploy} />
      </Section>
    </Sheet>
  );
}
