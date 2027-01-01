import type { ProjectSummary } from "@opsifier/contract";
import { useQueryClient } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { formatDateTime } from "../../lib/format";
import { errorMessage } from "../../lib/forms";
import { Button, Checkbox, Field, FormBanner, Input, Select, toast } from "../../ui";
import { EXPIRY_CHOICES, expiresInDays, formatUntil, projectExpiryApi } from "./api";

const CUSTOM = "custom";

/** `datetime-local` speaks the viewer's own time, without a zone. */
function toLocalInput(iso: string): string {
  const date = new Date(iso);
  const offset = date.getTimezoneOffset() * 60_000;
  return new Date(date.getTime() - offset).toISOString().slice(0, 16);
}

/**
 * When an ephemeral project goes and what goes with it. Anyone who sees the project reads it;
 * only an administrator changes it, as only one can delete the project.
 */
export function ExpirySettings({
  project,
  administrator,
}: {
  project: ProjectSummary;
  administrator: boolean;
}) {
  const { t, i18n } = useTranslation(["project-expiry", "sandboxes", "common"]);
  const queryClient = useQueryClient();
  const expiry = project.expiry;
  const [choice, setChoice] = useState<string>("7");
  const [custom, setCustom] = useState("");
  const [deleteVolumes, setDeleteVolumes] = useState(expiry?.deleteVolumes ?? false);
  const [pending, setPending] = useState<"save" | "clear" | null>(null);
  const [banner, setBanner] = useState<string | null>(null);

  // biome-ignore lint/correctness/useExhaustiveDependencies: refill when the stored choice changes
  useEffect(() => {
    setDeleteVolumes(expiry?.deleteVolumes ?? false);
    setCustom(expiry === null ? "" : toLocalInput(expiry.expiresAt));
  }, [expiry?.expiresAt, expiry?.deleteVolumes]);

  const refresh = () => queryClient.invalidateQueries({ queryKey: ["projects"] });

  const save = async () => {
    setBanner(null);
    const expiresAt =
      choice === CUSTOM
        ? custom === ""
          ? ""
          : new Date(custom).toISOString()
        : expiresInDays(Number(choice));
    if (expiresAt === "") {
      setBanner(t("settings.pickDate"));
      return;
    }
    setPending("save");
    try {
      await projectExpiryApi.set(project.name, { expiresAt, deleteVolumes });
      await refresh();
      toast.success(t("settings.saved"));
    } catch (error) {
      setBanner(errorMessage(error, t));
    } finally {
      setPending(null);
    }
  };

  const clear = async () => {
    setBanner(null);
    setPending("clear");
    try {
      await projectExpiryApi.clear(project.name);
      await refresh();
      toast.success(t("settings.cleared"));
    } catch (error) {
      setBanner(errorMessage(error, t));
    } finally {
      setPending(null);
    }
  };

  const date = expiry === null ? "" : formatDateTime(expiry.expiresAt, i18n.language);
  const options = [
    ...EXPIRY_CHOICES.map((days) => ({
      value: String(days),
      label: t("settings.inDays", { count: days }),
    })),
    { value: CUSTOM, label: t("settings.custom") },
  ];

  return (
    <div className="grid max-w-[640px] gap-4">
      {project.sandboxOf !== undefined && <p className="text-sm text-muted">{t("sandboxes:keepHint")}</p>}
      {expiry === null ? (
        <p className="text-sm text-muted">{t("settings.stays")}</p>
      ) : expiry.removing ? (
        <FormBanner tone="warning">
          {t("settings.removing", { date })}
          {expiry.blocked !== null && ` ${t("settings.blocked", { reason: expiry.blocked })}`}
        </FormBanner>
      ) : (
        <p className="text-sm">
          {t(expiry.deleteVolumes ? "settings.goesWithVolumes" : "settings.goes", {
            date,
            when: formatUntil(expiry.expiresAt, i18n.language),
          })}
        </p>
      )}

      {!administrator ? (
        <p className="text-sm text-muted">{t("settings.adminOnly")}</p>
      ) : (
        <>
          {banner !== null && <FormBanner>{banner}</FormBanner>}
          <div className="grid gap-4 sm:grid-cols-2">
            <Field
              label={t(expiry === null ? "settings.removeIn" : "settings.moveTo")}
              hint={t("settings.whenHint")}
            >
              <Select value={choice} onValueChange={setChoice} options={options} />
            </Field>
            {choice === CUSTOM && (
              <Field label={t("settings.date")} hint={t("settings.dateHint")}>
                <Input
                  type="datetime-local"
                  value={custom}
                  onChange={(event) => setCustom(event.currentTarget.value)}
                />
              </Field>
            )}
          </div>
          <Checkbox
            label={t("settings.deleteVolumes")}
            hint={t("settings.deleteVolumesHint")}
            checked={deleteVolumes}
            onChange={(event) => setDeleteVolumes(event.currentTarget.checked)}
          />
          <div className="flex flex-wrap gap-2">
            <Button variant="primary" pending={pending === "save"} disabled={pending !== null} onClick={save}>
              {t(expiry === null ? "settings.makeEphemeral" : "settings.saveDate")}
            </Button>
            {expiry !== null && (
              <Button
                variant="secondary"
                pending={pending === "clear"}
                disabled={pending !== null}
                onClick={clear}
              >
                {t("settings.keep")}
              </Button>
            )}
          </div>
        </>
      )}
    </div>
  );
}
