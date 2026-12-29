import type { ProjectSummary } from "@opsifier/contract";
import { useState } from "react";
import { useI18n } from "../../i18n/I18nProvider";
import { useServerQuery } from "../../state/use-server-query";
import { EmptyRow, Row, Section } from "../../ui/components";
import { SearchField } from "../../ui/kit/fields";
import { QueryPart } from "../../ui/kit/QueryPart";
import { Rows } from "../../ui/kit/Rows";
import { Sheet } from "../../ui/kit/sheet";

/** One project among all of them, found by its name: a panel may have a hundred. */
export function PickProject({
  title,
  among,
  onPick,
  onClose,
}: {
  title: string;
  /** Those that can be picked. All without it. */
  among?: (project: ProjectSummary) => boolean;
  onPick: (project: string) => void;
  onClose: () => void;
}) {
  const { t } = useI18n();
  const [words, setWords] = useState("");
  const projects = useServerQuery(["projects"], (api) => api.projects());
  const wanted = words.trim().toLowerCase();
  return (
    <Sheet title={title} onClose={onClose}>
      <SearchField value={words} onChange={setWords} placeholder={t("project.search")} />
      <QueryPart query={projects}>
        {(data) => {
          const found = data.projects.filter(
            (project) => (among?.(project) ?? true) && project.name.toLowerCase().includes(wanted),
          );
          return found.length === 0 ? (
            <EmptyRow text={t("projects.noMatch", { query: words.trim() })} />
          ) : (
            <Section>
              <Rows items={found} keyOf={(project) => project.name}>
                {(project) => (
                  <Row
                    title={project.name}
                    subtitle={t("projects.serviceCount", { count: project.services.length })}
                    onPress={() => onPick(project.name)}
                  />
                )}
              </Rows>
            </Section>
          );
        }}
      </QueryPart>
    </Sheet>
  );
}
