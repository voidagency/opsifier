import { Stack, useLocalSearchParams, useRouter } from "expo-router";
import { useState } from "react";
import { useI18n } from "../../i18n/I18nProvider";
import { useMay, useServerQuery } from "../../state/use-server-query";
import { Button, Row, Section } from "../../ui/components";
import { Icon } from "../../ui/kit/Icon";
import type { IconName } from "../../ui/kit/menu";
import { QueryScreen } from "../../ui/kit/QueryScreen";
import { Rows } from "../../ui/kit/Rows";
import { usePalette } from "../../ui/theme";
import { PickProject } from "../project/PickProject";
import { NewApp } from "./NewApp";
import { NewDatabase } from "./NewDatabase";
import { NewFromTemplate } from "./NewFromTemplate";
import { NewProjectSheet } from "./NewProjectSheet";

type Kind = "image" | "repository" | "database" | "template";

const ICONS: Record<Kind, IconName> = {
  image: "cube-outline",
  repository: "logo-github",
  database: "server-outline",
  template: "grid-outline",
};

/** What to add, and to which project when the address names none. */
export default function CreateScreen() {
  const { t } = useI18n();
  const router = useRouter();
  const palette = usePalette();
  const may = useMay();
  const asked = useLocalSearchParams<{ project?: string }>().project;
  const [picked, setPicked] = useState<string | null>(null);
  const [kind, setKind] = useState<Kind | null>(null);
  const [making, setMaking] = useState(false);
  const [picking, setPicking] = useState(false);
  const projects = useServerQuery(["projects"], (api) => api.projects());
  const templates = useServerQuery(["templates"], (api) => api.server.templates(), {
    staleTime: 10 * 60_000,
    enabled: may("templates"),
  });
  const project = asked ?? picked;
  const count = templates.data?.templates.length ?? 0;
  const allowed: Record<Kind, boolean> = {
    image: project === null || may("defineService", project),
    repository: may("githubRepositories") && (project === null || may("defineService", project)),
    database: project === null || may("createDatabase", project),
    template: count > 0 && (project === null || may("installTemplate", project)),
  };
  const kinds = (["image", "repository", "database", "template"] as const).filter((one) => allowed[one]);
  const close = () => setKind(null);
  return (
    <>
      <Stack.Screen options={{ title: t("create.title") }} />
      <QueryScreen query={projects}>
        {(data) => (
          <>
            {asked !== undefined ? null : (
              <Section title={t("create.project")}>
                <Row
                  title={project ?? t("create.choose")}
                  left={<Icon name="folder-outline" size={22} color={palette.accent} />}
                  onPress={() => setPicking(true)}
                />
              </Section>
            )}
            {asked === undefined && may("createProject") ? (
              <Button label={t("create.newProject")} variant="secondary" onPress={() => setMaking(true)} />
            ) : null}
            <Section
              title={t("create.what")}
              footer={project === null ? t("create.first") : t("create.into", { project })}
            >
              <Rows items={kinds} keyOf={(one) => one}>
                {(one) => (
                  <Row
                    title={t(`create.${one}.row`)}
                    subtitle={t(`create.${one}.hint`, { count })}
                    left={
                      <Icon
                        name={ICONS[one]}
                        size={22}
                        color={project === null ? palette.off : palette.accent}
                      />
                    }
                    onPress={project === null ? undefined : () => setKind(one)}
                  />
                )}
              </Rows>
            </Section>
            {project !== null && (kind === "image" || kind === "repository") ? (
              <NewApp project={project} from={kind} onClose={close} />
            ) : null}
            {project !== null && kind === "database" ? (
              <NewDatabase project={project} onClose={close} />
            ) : null}
            {project !== null && kind === "template" ? (
              <NewFromTemplate
                project={project}
                taken={
                  new Set(
                    data.projects
                      .find((one) => one.name === project)
                      ?.services.map((service) => service.name),
                  )
                }
                onClose={close}
              />
            ) : null}
          </>
        )}
      </QueryScreen>
      {picking ? (
        <PickProject
          title={t("create.choose")}
          among={(one) => may("createService", one.name)}
          onPick={(name) => {
            setPicked(name);
            setPicking(false);
          }}
          onClose={() => setPicking(false)}
        />
      ) : null}
      {making ? (
        <NewProjectSheet
          onCreated={(name) => {
            setMaking(false);
            setPicked(name);
            router.setParams({ project: undefined });
          }}
          onClose={() => setMaking(false)}
        />
      ) : null}
    </>
  );
}
