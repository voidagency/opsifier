import { useRouter } from "expo-router";
import { useI18n } from "../../i18n/I18nProvider";
import { useCall, useFollowAction } from "../../state/use-server-query";
import { Banner } from "../../ui/components";
import { ConfirmByName, Sheet } from "../../ui/kit/sheet";

/** Takes an empty project away. One that still holds services says what to do first. */
export function RemoveProject({
  project,
  services,
  onClose,
}: {
  project: string;
  services: number;
  onClose: () => void;
}) {
  const { t } = useI18n();
  const router = useRouter();
  const follow = useFollowAction();
  const remove = useCall((api) => api.deleteProject(project, project), {
    refresh: [["projects"]],
    onDone: (entry) => {
      onClose();
      if (router.canGoBack()) {
        router.back();
      }
      follow(entry);
    },
  });
  if (services > 0) {
    return (
      <Sheet title={t("project.remove.title", { project })} onClose={onClose}>
        <Banner tone="busy" text={t("project.remove.first", { count: services })} />
      </Sheet>
    );
  }
  return (
    <ConfirmByName
      title={t("project.remove.title", { project })}
      text={t("project.remove.text")}
      name={project}
      action={t("project.remove.action")}
      busy={remove.isPending}
      onConfirm={() => remove.mutate(undefined)}
      onClose={onClose}
    />
  );
}
