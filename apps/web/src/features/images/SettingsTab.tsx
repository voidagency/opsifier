import { buildSecretName, type ImageSettings } from "@opsifier/contract";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { Trash2 } from "lucide-react";
import { type ReactNode, useState } from "react";
import { useTranslation } from "react-i18next";
import { formatDateTime } from "../../lib/format";
import { errorMessage, useForm } from "../../lib/forms";
import {
  Button,
  Checkbox,
  ConfirmDialog,
  CopyButton,
  ErrorState,
  Field,
  FormBanner,
  Input,
  MonoValue,
  PasswordInput,
  type PictogramName,
  SectionIntro,
  Skeleton,
  Switch,
  toast,
} from "../../ui";
import { useProjectRole } from "../auth/identity";
import { imageSettingsQuery, imagesApi, imagesKey } from "./api";
import { requestOf } from "./draft";
import { ImageFields } from "./ImageFields";
import { useImageParams } from "./params";
import { useImageForm } from "./useImageForm";

interface SectionProps {
  settings: ImageSettings;
  admin: boolean;
}

function useSaved() {
  const queryClient = useQueryClient();
  return () => queryClient.invalidateQueries({ queryKey: imagesKey });
}

/** A part of the page that is saved on its own. */
function Part({
  pictogram,
  title,
  hint,
  children,
}: {
  pictogram: PictogramName;
  title: string;
  hint: string;
  children: ReactNode;
}) {
  return (
    <section className="grid grid-cols-1 gap-3 border-t pt-6" aria-label={title}>
      <div className="grid grid-cols-1 gap-1">
        <SectionIntro pictogram={pictogram} title={title} />
        <p className="text-sm text-muted">{hint}</p>
      </div>
      {children}
    </section>
  );
}

function MainSettings({ settings, admin }: SectionProps) {
  const { t } = useTranslation(["images", "common"]);
  const refresh = useSaved();
  const { projectName, name } = settings;
  const { form, problems } = useImageForm({ settings }, async (draft) => {
    const saved = await imagesApi.save(projectName, name, requestOf(draft));
    toast.success(t("settings.saved"), t("settings.savedHint"));
    void refresh();
    return saved;
  });
  return (
    <form onSubmit={form.handleSubmit} noValidate>
      <fieldset disabled={!admin} className="grid grid-cols-1 min-w-0 gap-10">
        <ImageFields
          form={form}
          problems={problems}
          project={projectName}
          settings={settings}
          admin={admin}
          github={admin && settings.githubConfigured}
        />
        {form.banner && <FormBanner>{form.banner}</FormBanner>}
        {admin && (
          <div>
            <Button type="submit" variant="primary" pending={form.pending}>
              {t("settings.save")}
            </Button>
          </div>
        )}
      </fieldset>
    </form>
  );
}

function SecretForm({ settings }: { settings: ImageSettings }) {
  const { t } = useTranslation(["images", "common"]);
  const refresh = useSaved();
  const form = useForm({
    t,
    initialValues: { name: "", value: "", tagsOnly: false },
    validate: (values) => ({
      ...(buildSecretName.safeParse(values.name).success ? {} : { name: t("errors.secretName") }),
      ...(values.value === "" ? { value: t("errors.secretValue") } : {}),
    }),
    onSubmit: async ({ name, value, tagsOnly }) => {
      // A new value for one that is there already changes nothing of who is given it, unless it is asked.
      await imagesApi.saveSecret(settings.projectName, settings.name, name, {
        value,
        ...(tagsOnly ? { tagsOnly } : {}),
      });
      form.reset({ name: "", value: "", tagsOnly: false });
      toast.success(t("secrets.saved"), t("settings.savedHint"));
      void refresh();
    },
  });
  return (
    <form
      onSubmit={form.handleSubmit}
      noValidate
      className="grid grid-cols-1 gap-3 sm:grid-cols-[1fr_1fr_auto] sm:items-start"
    >
      {form.banner && <FormBanner className="sm:col-span-3">{form.banner}</FormBanner>}
      <Field label={t("secrets.name")} hint={t("secrets.nameHint")} error={form.errors.name}>
        <Input
          {...form.field("name")}
          mono
          placeholder="NPM_TOKEN"
          autoComplete="off"
          autoCapitalize="none"
          spellCheck={false}
        />
      </Field>
      <Field label={t("secrets.value")} hint={t("secrets.valueHint")} error={form.errors.value}>
        <PasswordInput {...form.field("value")} autoComplete="new-password" />
      </Field>
      <Button type="submit" pending={form.pending} className="justify-self-start sm:mt-7">
        {t("secrets.add")}
      </Button>
      <Checkbox
        className="sm:col-span-3"
        checked={form.values.tagsOnly}
        onChange={(event) => form.set("tagsOnly", event.currentTarget.checked)}
        label={t("secrets.tagsOnly")}
        hint={t("secrets.tagsOnlyHint")}
      />
    </form>
  );
}

function Secrets({ settings, admin }: SectionProps) {
  const { t, i18n } = useTranslation(["images", "common"]);
  const refresh = useSaved();
  const [removing, setRemoving] = useState<string | null>(null);
  const { projectName, name: image, secrets } = settings;
  const giveTo = async (name: string, tagsOnly: boolean) => {
    try {
      await imagesApi.saveSecret(projectName, image, name, { tagsOnly });
      toast.success(t("secrets.saved"), t("settings.savedHint"));
      await refresh();
    } catch (failure) {
      toast.error(t("secrets.notSaved"), errorMessage(failure, t));
    }
  };
  return (
    <Part pictogram="access" title={t("secrets.title")} hint={t("secrets.hint")}>
      {secrets.length === 0 ? (
        <p className="text-sm text-muted">{t("secrets.none")}</p>
      ) : (
        <ul className="border-y">
          {secrets.map(({ name, updatedAt, tagsOnly }) => (
            <li
              key={name}
              className="flex flex-wrap items-center gap-x-3 gap-y-1 border-b py-2 last:border-b-0"
            >
              <span className="min-w-0 flex-1 basis-48 font-mono text-sm wrap-anywhere">{name}</span>
              <span className="text-xs text-muted">{formatDateTime(updatedAt, i18n.language)}</span>
              <Switch
                checked={tagsOnly}
                onCheckedChange={(checked) => void giveTo(name, checked)}
                disabled={!admin}
                aria-label={t("secrets.tagsOnlyOf", { name })}
                label={t("secrets.tagsOnly")}
              />
              {admin && (
                <Button
                  size="sm"
                  variant="ghost"
                  aria-label={t("secrets.remove", { name })}
                  onClick={() => setRemoving(name)}
                  icon={<Trash2 aria-hidden="true" className="size-4" />}
                />
              )}
            </li>
          ))}
        </ul>
      )}
      {admin && <SecretForm settings={settings} />}
      <ConfirmDialog
        open={removing !== null}
        onOpenChange={(open) => !open && setRemoving(null)}
        title={t("secrets.removeTitle", { name: removing ?? "" })}
        description={t("secrets.removeHint")}
        confirmLabel={t("secrets.removeConfirm")}
        onConfirm={async () => {
          await imagesApi.deleteSecret(projectName, image, removing ?? "");
          toast.success(t("secrets.removed"));
          await refresh();
        }}
      />
    </Part>
  );
}

/** The key that opens a private repository, and nothing else. */
function DeployKey({ settings, admin }: SectionProps) {
  const { t } = useTranslation(["images", "common"]);
  const refresh = useSaved();
  const [dialog, setDialog] = useState<"replace" | "remove" | null>(null);
  const { projectName, name, deployKey } = settings;
  const make = async () => {
    await imagesApi.makeDeployKey(projectName, name);
    toast.success(t("key.made"), t("key.madeHint"));
    await refresh();
  };
  return (
    <Part pictogram="git" title={t("key.title")} hint={t("key.hint")}>
      {deployKey === null ? (
        admin ? (
          <div>
            <Button
              onClick={() =>
                make().catch((failure) => toast.error(t("key.notMade"), errorMessage(failure, t)))
              }
            >
              {t("key.make")}
            </Button>
          </div>
        ) : (
          <p className="text-sm text-muted">{t("key.none")}</p>
        )
      ) : (
        <>
          <div className="flex items-start gap-2 rounded-sm border bg-raised p-2.5">
            <code className="min-w-0 flex-1 font-mono text-xs break-all">{deployKey.publicKey}</code>
            <CopyButton value={deployKey.publicKey} label={t("key.copy")} />
          </div>
          <p className="text-xs text-muted">
            <span className="mr-2 font-mono wrap-anywhere">{deployKey.fingerprint}</span>
            {deployKey.boundTo === null
              ? t("key.unused")
              : t("key.boundTo", { repository: deployKey.boundTo })}
          </p>
          {admin && (
            <div className="flex flex-wrap gap-2">
              <Button size="sm" onClick={() => setDialog("replace")}>
                {t("key.replace")}
              </Button>
              <Button size="sm" onClick={() => setDialog("remove")}>
                {t("key.remove")}
              </Button>
            </div>
          )}
          <ConfirmDialog
            open={dialog === "replace"}
            onOpenChange={(open) => !open && setDialog(null)}
            title={t("key.replaceTitle")}
            description={t("key.replaceHint")}
            confirmLabel={t("key.replace")}
            onConfirm={make}
          />
          <ConfirmDialog
            open={dialog === "remove"}
            onOpenChange={(open) => !open && setDialog(null)}
            title={t("key.removeTitle")}
            description={t("key.replaceHint")}
            confirmLabel={t("key.remove")}
            onConfirm={async () => {
              await imagesApi.deleteDeployKey(projectName, name);
              await refresh();
            }}
          />
        </>
      )}
    </Part>
  );
}

/** What tells the panel about a push at once. Without it, the regular look finds the same things later. */
function Signal({ settings, admin }: SectionProps) {
  const { t, i18n } = useTranslation(["images", "common"]);
  const refresh = useSaved();
  const [removing, setRemoving] = useState(false);
  const [issued, setIssued] = useState<{ secret: string | null; refusal: string | null } | null>(null);
  const { projectName, name, signal } = settings;
  const make = async () => {
    try {
      const { secret, refusal } = await imagesApi.makeSignal(projectName, name);
      setIssued({ secret, refusal });
      await refresh();
    } catch (failure) {
      toast.error(t("signal.notMade"), errorMessage(failure, t));
    }
  };
  const address = signal === null ? "" : `${window.location.origin}${signal.path}`;
  return (
    <Part pictogram="webhook" title={t("signal.title")} hint={t("signal.hint")}>
      {signal !== null && (
        <>
          {signal.paused && <FormBanner tone="warning">{t("signal.paused")}</FormBanner>}
          <div className="flex items-start gap-2 rounded-sm border bg-raised p-2.5">
            <code className="min-w-0 flex-1 font-mono text-xs break-all">{address}</code>
            <CopyButton value={address} label={t("signal.copyAddress")} />
          </div>
          <p className="text-xs text-muted">
            {`${t(signal.managed ? "signal.managed" : "signal.byHand")} · ${formatDateTime(signal.createdAt, i18n.language)}`}
          </p>
        </>
      )}
      {issued?.secret != null && (
        <FormBanner tone="warning" title={t("signal.secret")}>
          <div className="grid grid-cols-1 gap-2">
            {issued.refusal !== null && (
              <p>
                {t("signal.refused")} <span className="font-mono text-xs break-words">{issued.refusal}</span>
              </p>
            )}
            <MonoValue
              value={issued.secret}
              copy
              copyLabel={t("signal.copySecret")}
              className="text-xs text-ink"
            />
            <p>{t("signal.secretHint")}</p>
          </div>
        </FormBanner>
      )}
      {issued?.secret === null && <FormBanner tone="success">{t("signal.onGithub")}</FormBanner>}
      {admin && (
        <div className="flex flex-wrap gap-2">
          <Button size="sm" onClick={make}>
            {t(signal === null ? "signal.make" : "signal.replace")}
          </Button>
          {signal !== null && (
            <Button size="sm" onClick={() => setRemoving(true)}>
              {t("signal.remove")}
            </Button>
          )}
        </div>
      )}
      <ConfirmDialog
        open={removing}
        onOpenChange={setRemoving}
        title={t("signal.removeTitle")}
        description={t("signal.removeHint")}
        confirmLabel={t("signal.remove")}
        onConfirm={async () => {
          await imagesApi.deleteSignal(projectName, name);
          setIssued(null);
          await refresh();
        }}
      />
    </Part>
  );
}

function DeleteImage({ settings }: { settings: ImageSettings }) {
  const { t } = useTranslation("images");
  const [open, setOpen] = useState(false);
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const { projectName, name } = settings;
  return (
    <Part pictogram="settings" title={t("delete.title")} hint={t("delete.hint")}>
      <div>
        <Button variant="danger" onClick={() => setOpen(true)}>
          {t("delete.label")}
        </Button>
      </div>
      <ConfirmDialog
        open={open}
        onOpenChange={setOpen}
        title={t("delete.confirm", { image: name })}
        description={t("delete.hint")}
        confirmLabel={t("delete.label")}
        confirmText={name}
        onConfirm={async () => {
          await imagesApi.destroy(projectName, name, name);
          toast.success(t("delete.done", { image: name }));
          await navigate({ to: "/images" });
          queryClient.removeQueries({ queryKey: [...imagesKey, "image", projectName, name] });
          void queryClient.invalidateQueries({ queryKey: imagesKey });
        }}
      />
    </Part>
  );
}

/** What the image is built from and how, where it goes, and what it needs to read its repository. */
export function SettingsTab() {
  const { t } = useTranslation(["images", "common"]);
  const { project, image } = useImageParams();
  const { data, isError, error, refetch } = useQuery(imageSettingsQuery(project, image));
  const admin = useProjectRole(project) === "admin";
  if (data === undefined) {
    return isError ? (
      <ErrorState message={errorMessage(error, t)} onRetry={() => refetch()} />
    ) : (
      <div className="grid grid-cols-1 gap-3">
        <Skeleton className="h-24" />
        <Skeleton className="h-40" />
      </div>
    );
  }
  return (
    <div className="grid max-w-[900px] grid-cols-[minmax(0,1fr)] gap-10">
      {!admin && <FormBanner tone="info">{t("settings.readOnly")}</FormBanner>}
      <MainSettings settings={data} admin={admin} />
      <Secrets settings={data} admin={admin} />
      {(data.source.type === "git" || data.deployKey !== null) && <DeployKey settings={data} admin={admin} />}
      <Signal settings={data} admin={admin} />
      {admin && <DeleteImage settings={data} />}
    </div>
  );
}
