import type { ManagedNode, StrayService } from "@opsifier/contract";
import { useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { useForm } from "../../lib/forms";
import { Button, Checkbox, Dialog, FormBanner, toast } from "../../ui";
import { projectsKey } from "../projects/api";
import { nodesApi, nodesKey } from "./api";

/** A server can say it runs hundreds of them: the first ones are enough to know what it is about. */
const NAMED = 12;

/** Names in a sentence, the first ones only, with how many there are beside them. */
export function useNamed(): (names: readonly string[]) => string {
  const { t, i18n } = useTranslation("nodes");
  return (names) => {
    const sorted = [...new Set(names)].sort();
    const more = sorted.length - NAMED;
    return new Intl.ListFormat(i18n.language).format(
      more > 0 ? [...sorted.slice(0, NAMED), t("strays.more", { count: more })] : sorted,
    );
  };
}

/** Those a person can bring in, project by project. The others wait for something else to change. */
export const isToBring = ({ reason }: StrayService): boolean =>
  reason === "no_project" || reason === "not_brought";

/** Which projects of a server to manage from here: each gives that server what the project has here. */
export function BringInDialog({ node, onClose }: { node: ManagedNode; onClose: () => void }) {
  const { t } = useTranslation(["nodes", "common"]);
  const queryClient = useQueryClient();
  const named = useNamed();
  // As they were when this opened: the list behind it is read again all the while.
  const [strays] = useState(() => (node.details?.strays ?? []).filter(isToBring));
  const projects = [...new Set(strays.map(({ projectName }) => projectName))].sort();

  const form = useForm({
    t,
    initialValues: { projects: projects.length === 1 ? projects : [] },
    onSubmit: async ({ projects: chosen }) => {
      try {
        await nodesApi.bringIn(node.name, chosen);
      } finally {
        // Some may have come in before one that could not.
        await Promise.all([
          queryClient.invalidateQueries({ queryKey: nodesKey }),
          queryClient.invalidateQueries({ queryKey: projectsKey }),
        ]);
      }
      onClose();
      toast.success(t("bringIn.done", { count: chosen.length, projects: named(chosen) }));
    },
  });
  const chosen = form.values.projects;

  return (
    <Dialog
      open
      onOpenChange={(open) => !open && onClose()}
      size="sm"
      title={t("bringIn.title", { node: node.name })}
      description={t("bringIn.description")}
      onSubmit={form.handleSubmit}
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>
            {t("common:actions.cancel")}
          </Button>
          <Button
            type="submit"
            variant="primary"
            pending={form.pending}
            disabledReason={chosen.length === 0 ? t("bringIn.choose") : undefined}
          >
            {t("bringIn.submit")}
          </Button>
        </>
      }
    >
      <div className="grid gap-4">
        {form.banner && <FormBanner>{form.banner}</FormBanner>}
        <fieldset className="grid gap-3">
          <legend className="mb-2 text-sm font-medium">{t("bringIn.projects")}</legend>
          {projects.map((project) => {
            const services = strays.filter(({ projectName }) => projectName === project);
            return (
              <Checkbox
                key={project}
                label={<span className="font-mono break-all">{project}</span>}
                hint={t(`bringIn.${services[0]?.reason === "no_project" ? "no_project" : "not_brought"}`, {
                  services: named(services.map(({ name }) => name)),
                })}
                checked={chosen.includes(project)}
                onChange={(event) =>
                  form.set(
                    "projects",
                    event.currentTarget.checked
                      ? [...chosen, project]
                      : chosen.filter((other) => other !== project),
                  )
                }
              />
            );
          })}
        </fieldset>
        <p className="text-sm text-muted">{t("bringIn.gives", { node: node.name })}</p>
      </div>
    </Dialog>
  );
}
