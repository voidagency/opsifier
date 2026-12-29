import type { TemplateInstall } from "@opsifier/contract";
import { useRouter } from "expo-router";
import { useState } from "react";
import { useI18n } from "../../i18n/I18nProvider";
import { useServer } from "../../state/ServerContext";
import { useCall, useMay, useServerQuery } from "../../state/use-server-query";
import { Row, Section } from "../../ui/components";
import { copySecret } from "../../ui/kit/controls";
import { Icon } from "../../ui/kit/Icon";
import { MarkdownView } from "../../ui/kit/MarkdownView";
import { Rows } from "../../ui/kit/Rows";
import { Sheet } from "../../ui/kit/sheet";
import { routes } from "../../ui/navigation";
import { usePalette } from "../../ui/theme";

/** What was created here from templates: what to do next, and the passwords made up for it. */
export function Installs({ project }: { project: string }) {
  const { t } = useI18n();
  const may = useMay();
  const [open, setOpen] = useState<TemplateInstall | null>(null);
  const installs = useServerQuery(
    ["project", project, "templates"],
    (api) => api.server.templateInstalls(project),
    { enabled: may("templateInstalls", project) },
  );
  const found = installs.data?.installs ?? [];
  if (found.length === 0) {
    return null;
  }
  return (
    <Section title={t("project.installs.title")}>
      <Rows items={found} keyOf={(install) => install.id}>
        {(install) => (
          <Row
            title={install.templateName}
            subtitle={install.components.map((part) => part.service.name).join(", ")}
            onPress={() => setOpen(install)}
          />
        )}
      </Rows>
      {open === null ? null : <InstallSheet project={project} install={open} onClose={() => setOpen(null)} />}
    </Section>
  );
}

function InstallSheet({
  project,
  install,
  onClose,
}: {
  project: string;
  install: TemplateInstall;
  onClose: () => void;
}) {
  const { t, language } = useI18n();
  const { server } = useServer();
  const router = useRouter();
  const palette = usePalette();
  const may = useMay();
  const reveal = useCall(
    (api, secret: { service: string; name: string }) =>
      api.server.revealTemplateSecret(project, install.id, secret),
    { onDone: ({ value }) => copySecret(value, t("project.installs.copied")) },
  );
  const mayReveal = may("revealTemplateSecret", project);
  return (
    <Sheet title={install.templateName} onClose={onClose}>
      {install.instructions === null ? null : <MarkdownView text={install.instructions[language]} />}
      {install.secrets.length === 0 ? null : (
        <Section title={t("project.installs.secrets")}>
          <Rows items={install.secrets} keyOf={(secret) => `${secret.service}/${secret.name}`}>
            {(secret) => (
              <Row
                title={secret.label?.[language] ?? secret.name}
                subtitle={`${secret.service} · ••••••••`}
                right={<Icon name="copy-outline" size={18} color={palette.accent} />}
                chevron={false}
                accessibilityLabel={`${secret.label?.[language] ?? secret.name}, ${t("project.installs.reveal")}`}
                onPress={
                  mayReveal && !reveal.isPending
                    ? () => reveal.mutate({ service: secret.service, name: secret.name })
                    : undefined
                }
              />
            )}
          </Rows>
        </Section>
      )}
      <Section title={t("project.installs.parts")}>
        <Rows items={install.components} keyOf={(part) => part.service.name}>
          {(part) => (
            <Row
              title={part.service.name}
              subtitle={part.url ?? undefined}
              onPress={() => {
                onClose();
                router.push(routes.service(server.id, project, part.service.name));
              }}
            />
          )}
        </Rows>
      </Section>
    </Sheet>
  );
}
