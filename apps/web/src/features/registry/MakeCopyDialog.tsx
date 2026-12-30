import { createRegistryCopyRequest, type RegistryCopies } from "@opsifier/contract";
import { useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { formatBytes } from "../../lib/format";
import { useForm } from "../../lib/forms";
import { Button, Dialog, Field, FormBanner, Input, Select, toast } from "../../ui";
import { useServerName } from "../nodes/servers";
import { projectsKey } from "../projects/api";
import { useServiceParams } from "../services/api";
import { registryApi, registryKey } from "./api";
import { nameForCopy, nameIn } from "./copies-values";

/** Less than a fifth to spare is worth a word: images only pile up. */
const SPARE = 1.2;

/** Where a copy of a registry goes, and what it is called. */
export function MakeCopyDialog({
  data: { original, copies, places },
  open,
  onOpenChange,
}: {
  data: RegistryCopies;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const { t } = useTranslation(["registry", "services", "common"]);
  const { project, service } = useServiceParams();
  const queryClient = useQueryClient();
  const serverName = useServerName();
  const [picked, setPicked] = useState<string | null>(null);
  const said = nameIn(project, original);

  const free = places.filter(({ obstacle }) => obstacle === null);
  // Another server by itself: next to its original, a copy is lost with it.
  const place =
    free.find(({ node }) => node === picked) ?? free.find(({ sameServer }) => !sameServer) ?? free[0];

  const form = useForm({
    t,
    initialValues: { name: "" },
    validate: ({ name }) =>
      createRegistryCopyRequest.safeParse({ name }).success
        ? {}
        : { name: name === "" ? t("services:create.required") : t("services:create.invalid") },
    onSubmit: async ({ name }) => {
      if (place === undefined) {
        return;
      }
      await registryApi.makeCopy(original.project, original.service, { name, node: place.node });
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: registryKey(project, service) }),
        queryClient.invalidateQueries({ queryKey: projectsKey }),
      ]);
      onOpenChange(false);
      toast.success(t("copies.form.done", { name, original: said }));
    },
  });

  // biome-ignore lint/correctness/useExhaustiveDependencies: each opening starts from a clean form
  useEffect(() => {
    if (open) {
      form.reset({ name: nameForCopy(original.service, copies) });
      setPicked(null);
    }
  }, [open]);

  const nameOf = ({ node, label }: RegistryCopies["places"][number]) => label ?? serverName(node);
  const isTight =
    place !== undefined &&
    place.freeBytes !== null &&
    original.bytes !== null &&
    place.freeBytes < original.bytes * SPARE;

  return (
    <Dialog
      open={open}
      onOpenChange={onOpenChange}
      size="sm"
      title={t("copies.form.title", { original: said })}
      description={t("copies.form.description", { original: said })}
      onSubmit={form.handleSubmit}
      footer={
        <>
          <Button variant="ghost" onClick={() => onOpenChange(false)}>
            {t("common:actions.cancel")}
          </Button>
          <Button
            type="submit"
            variant="primary"
            pending={form.pending}
            disabledReason={place === undefined ? t("copies.form.nowhere") : undefined}
          >
            {t("copies.form.submit")}
          </Button>
        </>
      }
    >
      <div className="grid gap-4">
        {form.banner && <FormBanner>{form.banner}</FormBanner>}
        <Field
          label={t("services:create.name")}
          hint={t("services:create.nameHint")}
          error={form.errors.name}
        >
          <Input {...form.field("name")} mono autoComplete="off" spellCheck={false} />
        </Field>
        {places.length > 1 && (
          <Field
            label={t("copies.form.server")}
            hint={
              original.bytes === null || original.bytes === 0
                ? t("copies.form.serverHintUnknown")
                : t("copies.form.serverHint", { size: formatBytes(original.bytes) })
            }
          >
            <Select
              value={place?.node}
              onValueChange={setPicked}
              placeholder={t("copies.form.nowhere")}
              options={places.map((entry) => ({
                value: entry.node,
                label:
                  entry.obstacle !== null
                    ? t(`copies.form.obstacles.${entry.obstacle}`, { server: nameOf(entry), original: said })
                    : entry.freeBytes === null
                      ? nameOf(entry)
                      : t("copies.form.place", {
                          server: nameOf(entry),
                          free: formatBytes(entry.freeBytes),
                        }),
                disabled: entry.obstacle !== null,
              }))}
            />
          </Field>
        )}
        {place?.sameServer && <FormBanner tone="info">{t("copies.form.sameServer")}</FormBanner>}
        {isTight && (
          <FormBanner tone="warning">
            {t("copies.form.tight", {
              free: formatBytes(place.freeBytes),
              size: formatBytes(original.bytes),
            })}
          </FormBanner>
        )}
        {places.some(({ obstacle }) => obstacle === "no-address") && (
          <FormBanner tone="info">
            {t("copies.form.noAddress", { original: said })}{" "}
            <Link
              to="/projects/$project/registry/$service/domains"
              params={{ project: original.project, service: original.service }}
              className="underline decoration-off underline-offset-4 hover:decoration-current"
            >
              {t("problems.domains")}
            </Link>
          </FormBanner>
        )}
      </div>
    </Dialog>
  );
}
