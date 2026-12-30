import { type ServiceSource, saveSourceRequest } from "@opsifier/contract";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { schemaErrors, useForm } from "../../../../lib/forms";
import { Button, Field, FormBanner, Input, PasswordInput } from "../../../../ui";
import { Combobox } from "./Combobox";
import { PanelVersions, QuietRegistries, usePanelImages } from "./panel-images";
import { type SourceSectionProps, useSaveSource } from "./SourceFormShared";

type ImageSource = Extract<ServiceSource, { type: "image" }>;

const initialFrom = (source: ImageSource | null) => ({
  image: source?.image ?? "",
  username: source?.username ?? "",
  password: "",
});

/**
 * The image to run and how to reach a private registry. The API never sends a stored password back. One of a
 * registry of this panel is chosen from a list, with its version, and needs no password when it is open to
 * the project. Any other is typed, as is one of a registry that does not answer.
 */
export function ImageSourceForm({
  project,
  service,
  source,
  onSaved,
  submitLabel,
  autoFocus,
}: SourceSectionProps & { autoFocus: boolean }) {
  const { t } = useTranslation("service-source");
  const saved = source?.type === "image" ? source : null;
  const hasPassword = saved?.hasPassword ?? false;
  const { save } = useSaveSource({ project, service, onSaved });
  const [wantsPassword, setWantsPassword] = useState(false);

  const form = useForm({
    t,
    initialValues: initialFrom(saved),
    validate: (values) => {
      const errors = schemaErrors<"image" | "username" | "password">(
        saveSourceRequest,
        {
          type: "image",
          image: values.image,
          username: values.username || undefined,
          password: values.password || undefined,
        },
        { image: values.image.trim() === "" ? t("errors.imageRequired") : t("errors.imageInvalid") },
      );
      if (values.username.trim() === "" && values.password !== "") {
        errors.username = t("errors.usernameRequired");
      }
      if (values.username.trim() !== "" && values.password === "" && !hasPassword) {
        errors.password = t("errors.passwordRequired");
      }
      return errors;
    },
    onSubmit: async (values) => {
      const result = await save({
        image: values.image,
        username: values.username,
        ...(values.password === "" ? {} : { password: values.password }),
      });
      form.reset(initialFrom(result as ImageSource));
    },
  });

  const panel = usePanelImages(project, form.values.image);
  const hasUsername = form.values.username !== "";
  const showsPassword =
    wantsPassword || hasUsername || panel.state === "elsewhere" || panel.state === "closed";
  const writeImage = (image: string) => {
    form.set("image", image);
    panel.follow(image);
    if (panel.options.some((option) => option.value === image)) {
      // What is on offer here needs none, and the one it had was for another image.
      form.set("username", "");
      form.set("password", "");
      setWantsPassword(false);
    }
  };

  return (
    <form onSubmit={form.handleSubmit} noValidate className="grid max-w-[650px] gap-4">
      {form.banner && <FormBanner>{form.banner}</FormBanner>}
      <Field
        label={t("image")}
        hint={t(panel.registries.length > 0 ? "panel.imageHint" : "imageHint")}
        error={form.errors.image}
      >
        <Combobox
          name="image"
          value={form.values.image}
          onValueChange={writeImage}
          options={panel.options}
          filter={false}
          moreText={panel.hasMore ? t("panel.more") : undefined}
          placeholder="name:tag"
          autoFocus={autoFocus}
        />
      </Field>
      <QuietRegistries registries={panel.registries} />
      <PanelVersions
        panel={panel}
        isRefused={form.errors.image !== undefined}
        onChoose={(image) => form.set("image", image)}
      />
      {showsPassword ? (
        <fieldset className="m-0 grid gap-4 border-0 p-0">
          <legend className="mb-1 text-xs text-muted">
            {t(panel.state === "open" && hasUsername ? "panel.clearPassword" : "registryHint")}
          </legend>
          <Field label={t("username")} optional error={form.errors.username} hint={t("usernameHint")}>
            <Input {...form.field("username")} mono autoComplete="off" spellCheck={false} />
          </Field>
          <Field
            label={t("password")}
            optional
            hint={hasPassword ? t("passwordStored") : undefined}
            error={form.errors.password}
          >
            <PasswordInput
              {...form.field("password")}
              autoComplete="new-password"
              placeholder={hasPassword ? t("passwordPlaceholder") : undefined}
            />
          </Field>
        </fieldset>
      ) : (
        panel.state === "open" && (
          <p className="text-sm text-muted">
            {t("panel.noPassword")}{" "}
            <button
              type="button"
              className="underline decoration-off underline-offset-4 hover:decoration-current"
              onClick={() => setWantsPassword(true)}
            >
              {t("panel.giveOne")}
            </button>
          </p>
        )
      )}
      <div>
        <Button type="submit" variant="primary" pending={form.pending}>
          {submitLabel}
        </Button>
      </div>
    </form>
  );
}
