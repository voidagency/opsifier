import {
  createRegistryAccessRequest,
  isRegistryImagePattern,
  MAX_REGISTRY_ACCESS_IMAGES,
  type RegistryAccess,
  type RegistryAccessLevel,
  type RegistryAccessWithPassword,
  registryAccessLevels,
  registryAccessName,
} from "@opsifier/contract";
import { useQueryClient } from "@tanstack/react-query";
import { useEffect } from "react";
import { useTranslation } from "react-i18next";
import { useForm } from "../../lib/forms";
import { Button, Dialog, Field, FormBanner, Input, Segmented, Textarea, toast } from "../../ui";
import { useServiceParams } from "../services/api";
import { registryApi, registryKey } from "./api";
import { dayOf, endOfDay } from "./dates";

interface AccessValues extends Record<string, unknown> {
  name: string;
  level: RegistryAccessLevel;
  images: string;
  until: string;
}

const NEW: AccessValues = { name: "", level: "pull", images: "", until: "" };

/** One image a line. What is pasted often has the registry's address in front: it is not part of the name. */
export function readImages(typed: string, addresses: readonly string[]): string[] {
  const lines = typed
    .split(/[\s,]+/)
    .map((line) => {
      const address = addresses.find((known) => line.startsWith(`${known}/`));
      return address === undefined ? line : line.slice(address.length + 1);
    })
    .filter((line) => line !== "");
  return [...new Set(lines)];
}

/** A new access when `access` is null, else that one's images, level and end. Its password does not change. */
export function AccessDialog({
  access,
  addresses,
  open,
  onOpenChange,
  onCreated,
}: {
  access: RegistryAccess | null;
  addresses: readonly string[];
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onCreated: (created: RegistryAccessWithPassword) => void;
}) {
  const { t } = useTranslation(["registry", "common"]);
  const { project, service } = useServiceParams();
  const queryClient = useQueryClient();

  const form = useForm<AccessValues>({
    t,
    initialValues: NEW,
    validate: ({ name, images, until }) => {
      const wanted = readImages(images, addresses);
      const wrong = wanted.find((image) => !isRegistryImagePattern(image));
      const kept = access?.expiresAt != null && until === dayOf(access.expiresAt);
      return {
        name:
          access !== null || registryAccessName.safeParse(name).success
            ? undefined
            : t(name.trim() === "" ? "accessForm.name.none" : "accessForm.name.wrong"),
        images:
          wanted.length === 0
            ? t("accessForm.images.none")
            : wrong !== undefined
              ? t("accessForm.images.wrong", { image: wrong })
              : wanted.length > MAX_REGISTRY_ACCESS_IMAGES
                ? t("accessForm.images.tooMany", { count: MAX_REGISTRY_ACCESS_IMAGES })
                : undefined,
        until: until !== "" && !kept && until < dayOf(Date.now()) ? t("accessForm.until.past") : undefined,
      };
    },
    onSubmit: async ({ name, level, images, until }) => {
      const before = access?.expiresAt ?? null;
      const settings = {
        level,
        images: readImages(images, addresses),
        // The end it had is sent back as it was, so that saving something else does not move it.
        expiresAt:
          until === "" ? null : before !== null && until === dayOf(before) ? before : endOfDay(until),
      };
      if (access === null) {
        const { name: user } = createRegistryAccessRequest.parse({ name, ...settings });
        onCreated(await registryApi.createAccess(project, service, { name: user, ...settings }));
      } else {
        const saved = await registryApi.updateAccess(project, service, access.id, settings);
        toast.success(t(`accessForm.saved.${saved.settings}`, { name: access.name }));
      }
      await queryClient.invalidateQueries({ queryKey: registryKey(project, service) });
      onOpenChange(false);
    },
  });

  // biome-ignore lint/correctness/useExhaustiveDependencies: each opening starts from what is saved
  useEffect(() => {
    if (open) {
      form.reset(
        access === null
          ? NEW
          : {
              name: access.name,
              level: access.level,
              images: access.images.join("\n"),
              until: access.expiresAt === null ? "" : dayOf(access.expiresAt),
            },
      );
    }
  }, [open]);

  const { level } = form.values;
  return (
    <Dialog
      open={open}
      onOpenChange={onOpenChange}
      title={access === null ? t("accessForm.new") : t("accessForm.change", { name: access.name })}
      description={t(access === null ? "accessForm.newDescription" : "accessForm.changeDescription")}
      onSubmit={form.handleSubmit}
      footer={
        <>
          <Button variant="ghost" onClick={() => onOpenChange(false)}>
            {t("common:actions.cancel")}
          </Button>
          <Button type="submit" variant="primary" pending={form.pending}>
            {t(access === null ? "accessForm.create" : "accessForm.save")}
          </Button>
        </>
      }
    >
      <div className="grid gap-5">
        {form.banner && <FormBanner>{form.banner}</FormBanner>}
        {access === null && (
          <Field label={t("accessForm.name.label")} hint={t("accessForm.name.hint")} error={form.errors.name}>
            <Input
              {...form.field("name")}
              mono
              autoFocus
              autoComplete="off"
              autoCapitalize="none"
              spellCheck={false}
              placeholder="shop-server"
            />
          </Field>
        )}
        <div className="grid justify-items-start gap-1.5">
          <span aria-hidden="true" className="text-sm font-medium">
            {t("accessForm.level")}
          </span>
          <Segmented
            label={t("accessForm.level")}
            value={level}
            onChange={(next) => form.set("level", next)}
            options={registryAccessLevels.map((value) => ({ value, label: t(`levels.${value}`) }))}
          />
          <p aria-live="polite" className="text-xs text-muted">
            {t(`accessForm.levels.${level}`)}
          </p>
        </div>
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
        <Field
          label={t("accessForm.until.label")}
          hint={t("accessForm.until.hint")}
          error={form.errors.until}
          optional
        >
          <Input
            {...form.field("until")}
            type="date"
            // The browser would hold back every change to an access that has ended, whatever it is about.
            min={access?.ended ? undefined : dayOf(Date.now())}
            className="max-w-48"
          />
        </Field>
      </div>
    </Dialog>
  );
}
