import {
  createImageDestinationRequest,
  type ImageDestination,
  updateImageDestinationRequest,
} from "@opsifier/contract";
import { useTranslation } from "react-i18next";
import { schemaErrors, useForm } from "../../lib/forms";
import { Button, Dialog, Field, FormBanner, Input, PasswordInput, toast } from "../../ui";
import { imageBuildingApi } from "./api";
import { useBuildCalls } from "./calls";

/** A registry and the account the panel uses there. It signs in before it keeps either. */
export function RegistryDialog({
  registry,
  onClose,
}: {
  /** Null for a new one. */
  registry: ImageDestination | null;
  onClose: () => void;
}) {
  const { t } = useTranslation(["settings-image-building", "common"]);
  const { refresh } = useBuildCalls();
  const form = useForm({
    t,
    initialValues: {
      name: registry?.name ?? "",
      address: registry?.address ?? "docker.io",
      username: registry?.username ?? "",
      password: "",
    },
    validate: (values) =>
      schemaErrors<"name" | "address" | "username" | "password">(
        registry === null ? createImageDestinationRequest : updateImageDestinationRequest,
        { ...values, password: values.password === "" && registry !== null ? undefined : values.password },
        {
          name: t("registry.errors.name"),
          address: t("registry.errors.address"),
          username: t("registry.errors.username"),
          password: t("registry.errors.password"),
        },
      ),
    onSubmit: async ({ password, ...values }) => {
      if (registry === null) {
        await imageBuildingApi.addDestination({ ...values, password });
      } else {
        await imageBuildingApi.saveDestination(registry.id, {
          ...values,
          ...(password === "" ? {} : { password }),
        });
      }
      toast.success(t(registry === null ? "registry.added" : "registry.saved"));
      await refresh();
      onClose();
    },
  });
  return (
    <Dialog
      open
      onOpenChange={(open) => !open && !form.pending && onClose()}
      title={registry === null ? t("registry.add") : t("registry.edit", { name: registry.name })}
      description={t("registry.description")}
      onSubmit={form.handleSubmit}
      footer={
        <>
          <Button variant="ghost" onClick={onClose} disabled={form.pending}>
            {t("common:actions.cancel")}
          </Button>
          <Button type="submit" variant="primary" pending={form.pending}>
            {t(registry === null ? "registry.submit" : "save")}
          </Button>
        </>
      }
    >
      <div className="grid grid-cols-1 gap-4">
        {form.banner && <FormBanner>{form.banner}</FormBanner>}
        <Field label={t("registry.name")} hint={t("registry.nameHint")} error={form.errors.name}>
          <Input {...form.field("name")} autoComplete="off" />
        </Field>
        <Field label={t("registry.address")} hint={t("registry.addressHint")} error={form.errors.address}>
          <Input
            {...form.field("address")}
            mono
            autoComplete="off"
            autoCapitalize="none"
            spellCheck={false}
          />
        </Field>
        <Field label={t("registry.username")} hint={t("registry.usernameHint")} error={form.errors.username}>
          <Input
            {...form.field("username")}
            mono
            autoComplete="off"
            autoCapitalize="none"
            spellCheck={false}
          />
        </Field>
        <Field
          label={t("registry.password")}
          hint={t(registry === null ? "registry.passwordHint" : "registry.passwordKept")}
          error={form.errors.password}
        >
          <PasswordInput {...form.field("password")} autoComplete="new-password" />
        </Field>
      </div>
    </Dialog>
  );
}
