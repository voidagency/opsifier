import { isRegistryImagePattern, MAX_REGISTRY_ACCESS_IMAGES, type RegistryShare } from "@opsifier/contract";
import { useQueryClient } from "@tanstack/react-query";
import { useEffect } from "react";
import { useTranslation } from "react-i18next";
import { useForm } from "../../../lib/forms";
import { Button, Dialog, Field, FormBanner, Select, Textarea, toast } from "../../../ui";
import { useServiceParams } from "../../services/api";
import { readImages } from "../AccessDialog";
import { registryKey } from "../api";
import { saveShare } from "./api";

/** Stands for every project in the list. No project can have this name. */
const EVERY = "*";

interface ShareValues extends Record<string, unknown> {
  project: string;
  images: string;
}

/** Opens a registry to a project or to all of them when `share` is null, else changes what that one opens. */
export function ShareDialog({
  share,
  projects,
  everywhere,
  addresses,
  open,
  onOpenChange,
}: {
  share: RegistryShare | null;
  /** The projects to choose from. */
  projects: readonly string[];
  /** Whether every project can be chosen at once. */
  everywhere: boolean;
  addresses: readonly string[];
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const { t } = useTranslation(["registry", "common"]);
  const { project: home, service } = useServiceParams();
  const queryClient = useQueryClient();
  const nameOf = (project: string | null) => project ?? t("shares.everyProject");

  const form = useForm<ShareValues>({
    t,
    initialValues: { project: "", images: "" },
    validate: ({ project, images }) => {
      const wanted = readImages(images, addresses);
      const wrong = wanted.find((image) => !isRegistryImagePattern(image));
      return {
        project: project === "" ? t("shares.form.projectNone") : undefined,
        images:
          wanted.length === 0
            ? t("accessForm.images.none")
            : wrong !== undefined
              ? t("accessForm.images.wrong", { image: wrong })
              : wanted.length > MAX_REGISTRY_ACCESS_IMAGES
                ? t("accessForm.images.tooMany", { count: MAX_REGISTRY_ACCESS_IMAGES })
                : undefined,
      };
    },
    onSubmit: async (values) => {
      const project = values.project === EVERY ? null : values.project;
      const { settings } = await saveShare(home, service, {
        project,
        images: readImages(values.images, addresses),
      });
      toast.success(t(`shares.form.saved.${settings}`, { project: nameOf(project) }));
      await queryClient.invalidateQueries({ queryKey: registryKey(home, service) });
      onOpenChange(false);
    },
  });

  // biome-ignore lint/correctness/useExhaustiveDependencies: each opening starts from what is saved
  useEffect(() => {
    if (open) {
      form.reset(
        share === null
          ? { project: "", images: "" }
          : { project: share.project ?? EVERY, images: share.images.join("\n") },
      );
    }
  }, [open]);

  const isNew = share === null;
  return (
    <Dialog
      open={open}
      onOpenChange={onOpenChange}
      title={isNew ? t("shares.form.new") : t("shares.form.change", { project: nameOf(share.project) })}
      description={t(isNew ? "shares.form.newDescription" : "shares.form.changeDescription")}
      onSubmit={form.handleSubmit}
      footer={
        <>
          <Button variant="ghost" onClick={() => onOpenChange(false)}>
            {t("common:actions.cancel")}
          </Button>
          <Button type="submit" variant="primary" pending={form.pending}>
            {t(isNew ? "shares.form.submit" : "shares.form.save")}
          </Button>
        </>
      }
    >
      <div className="grid gap-5">
        {form.banner && <FormBanner>{form.banner}</FormBanner>}
        {isNew && (
          <Field
            label={t("shares.form.project")}
            hint={form.values.project === EVERY ? t("shares.form.everyHint") : undefined}
            error={form.errors.project}
          >
            <Select
              value={form.values.project}
              onValueChange={(project) => form.set("project", project)}
              placeholder={t("shares.form.choose")}
              options={[
                ...(everywhere ? [{ value: EVERY, label: t("shares.everyProject") }] : []),
                ...projects.map((name) => ({ value: name, label: name })),
              ]}
            />
          </Field>
        )}
        <Field
          label={t("accessForm.images.label")}
          hint={t("accessForm.images.hint")}
          error={form.errors.images}
        >
          <Textarea
            {...form.field("images")}
            mono
            rows={4}
            autoCapitalize="none"
            spellCheck={false}
            placeholder={"team/site\nteam/*"}
          />
        </Field>
      </div>
    </Dialog>
  );
}
