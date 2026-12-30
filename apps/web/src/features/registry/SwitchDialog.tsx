import type { ActionEntry, RegistryCopies, RegistryCopy } from "@opsifier/contract";
import { useQueryClient } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import { formatRelativeTime } from "../../lib/format";
import { ConfirmDialog, FormBanner } from "../../ui";
import { useServiceParams } from "../services/api";
import { registryApi, registryKey } from "./api";
import { nameIn } from "./copies-values";

/** The dialog names as many tags. */
const NAMED = 5;

/** Has a copy take the place of its original: what that changes, or what is lost with one that is gone. */
export function SwitchDialog({
  copy,
  original,
  onClose,
  onStarted,
}: {
  copy: RegistryCopy | null;
  /** As it is now, and not as it was when the dialog opened: it may stop answering, or be back. */
  original: RegistryCopies["original"];
  onClose: () => void;
  onStarted: (action: ActionEntry, copy: RegistryCopy) => void;
}) {
  const { t, i18n } = useTranslation("registry");
  const { project, service } = useServiceParams();
  const queryClient = useQueryClient();
  if (copy === null) {
    return null;
  }
  const alive = original.state === "answering";
  const names = { copy: nameIn(project, copy), original: nameIn(project, original) };
  const differing = copy.onlyHere
    .filter(({ differs }) => differs)
    .slice(0, NAMED)
    .map(({ image, tag }) => `${image}:${tag}`);
  const more = copy.onlyHereDiffering - differing.length;
  // Some of what people get under the same tag as before is another version from then on.
  const changes =
    differing.length === 0
      ? null
      : t("copies.switch.differing", {
          ...names,
          tags: new Intl.ListFormat(i18n.language).format(
            more > 0 ? [...differing, t("copies.switch.more", { count: more })] : differing,
          ),
        });

  return (
    <ConfirmDialog
      open
      onOpenChange={(open) => !open && onClose()}
      tone={alive ? "primary" : "danger"}
      size="md"
      title={t("copies.switch.title", names)}
      description={t(
        original.state === "gone" ? "copies.switch.descriptionGone" : "copies.switch.description",
        names,
      )}
      confirmLabel={t(alive ? "copies.switch.confirm" : "copies.switch.confirmLost")}
      confirmText={copy.service}
      onConfirm={async () => {
        const action = await registryApi
          .switchToCopy(copy.project, copy.service, { confirm: copy.service, withoutOriginal: !alive })
          // What was refused may be that things are no longer as the page shows them.
          .finally(() => queryClient.invalidateQueries({ queryKey: registryKey(project, service) }));
        onStarted(action, copy);
      }}
    >
      {alive ? (
        <ul className="grid list-disc gap-1.5 pl-5 text-sm">
          <li>{t("copies.switch.pulls")}</li>
          <li>{t("copies.switch.pushes")}</li>
          {changes !== null && <li className="[overflow-wrap:anywhere]">{changes}</li>}
          <li>{t("copies.switch.back")}</li>
        </ul>
      ) : (
        <FormBanner
          tone="warning"
          title={t(original.state === "gone" ? "copies.switch.gone" : "copies.switch.lost", names)}
        >
          {copy.currentAt === null
            ? t("copies.switch.hadNever", names)
            : t("copies.switch.had", {
                ...names,
                when: formatRelativeTime(copy.currentAt, i18n.language),
              })}
          {changes !== null && <span className="mt-1 block [overflow-wrap:anywhere]">{changes}</span>}
          {original.state === "silent" && (
            <span className="mt-1 block">{t("copies.switch.returns", names)}</span>
          )}
        </FormBanner>
      )}
    </ConfirmDialog>
  );
}
