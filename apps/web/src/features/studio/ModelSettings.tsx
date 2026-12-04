import type { SaveStudioModelRequest, StudioModelSetting } from "@opsifier/contract";
import { type QueryClient, useQuery, useQueryClient } from "@tanstack/react-query";
import { Globe, Lock, Plus, Trash2 } from "lucide-react";
import { useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { errorMessage, useForm } from "../../lib/forms";
import {
  Badge,
  Button,
  ConfirmDialog,
  Dialog,
  ErrorState,
  Field,
  FormBanner,
  Input,
  PasswordInput,
  Skeleton,
  Switch,
  toast,
} from "../../ui";
import { studioApi, studioModelSettingsQuery, studioModelsQuery } from "./api";

/** What a new model starts with: a local or slow model needs this long, docs/STUDIO.md says why. */
const NEW_TIMEOUT = "900";
const NEW_RETRIES = "1";
const NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

/** The settings' list and the workspace's model picker both read the agent server's models. */
const refreshModels = (queryClient: QueryClient) =>
  Promise.all([
    queryClient.invalidateQueries({ queryKey: studioModelSettingsQuery.queryKey }),
    queryClient.invalidateQueries({ queryKey: studioModelsQuery.queryKey }),
  ]);

/**
 * Settings, Studio, Models: the models the agent works with, kept in the agent server, managed here
 * instead of in its own interface. A key goes in once and never comes back.
 */
export function ModelSettingsSection() {
  const { t } = useTranslation(["studio", "common"]);
  const { data, isPending, isError, error, refetch } = useQuery(studioModelSettingsQuery);
  const [editing, setEditing] = useState<StudioModelSetting | "new" | null>(null);
  const models = data?.models ?? [];

  return (
    <section className="grid max-w-[620px] gap-3 border-t pt-5" aria-labelledby="studio-models-title">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-[min(100%,20rem)] flex-1">
          <h3 id="studio-models-title" className="font-medium">
            {t("modelSettings.title")}
          </h3>
          <p className="mt-1 text-sm text-muted">{t("modelSettings.description")}</p>
        </div>
        <Button
          icon={<Plus aria-hidden="true" className="size-4" />}
          onClick={() => setEditing("new")}
          disabled={isPending || isError}
        >
          {t("modelSettings.add")}
        </Button>
      </div>
      {isPending ? (
        <Skeleton className="h-16" />
      ) : isError ? (
        <ErrorState message={errorMessage(error, t)} onRetry={() => refetch()} />
      ) : models.length === 0 ? (
        <p className="text-sm text-muted">{t("modelSettings.none")}</p>
      ) : (
        <ul className="border-y">
          {models.map((model) => (
            <ModelRow key={model.name} model={model} onEdit={() => setEditing(model)} />
          ))}
        </ul>
      )}
      {editing !== null && (
        <ModelDialog
          model={editing === "new" ? null : editing}
          firstDefault={!models.some((model) => model.default)}
          taken={models.map((model) => model.name)}
          onClose={() => setEditing(null)}
        />
      )}
    </section>
  );
}

function ModelRow({ model, onEdit }: { model: StudioModelSetting; onEdit: () => void }) {
  const { t } = useTranslation(["studio", "common"]);
  const queryClient = useQueryClient();
  const [removing, setRemoving] = useState(false);
  const [checking, setChecking] = useState(false);
  const [defaulting, setDefaulting] = useState(false);

  const check = async () => {
    setChecking(true);
    try {
      const result = await studioApi.checkModel(model.name);
      if (result.ok) {
        toast.success(t("modelSettings.checkOk", { name: model.name }));
      } else {
        toast.error(t("modelSettings.checkFailed", { message: result.message ?? "" }));
      }
    } catch (reason) {
      toast.error(errorMessage(reason, t));
    } finally {
      setChecking(false);
    }
  };

  const makeDefault = async () => {
    setDefaulting(true);
    try {
      await studioApi.makeDefaultModel(model.name);
      toast.success(t("modelSettings.defaultDone", { name: model.name }));
      await refreshModels(queryClient);
    } catch (reason) {
      toast.error(errorMessage(reason, t));
    } finally {
      setDefaulting(false);
    }
  };

  const remove = async () => {
    await studioApi.removeModel(model.name);
    toast.success(t("modelSettings.removed", { name: model.name }));
    await refreshModels(queryClient);
  };

  const details = [
    model.model ?? "?",
    model.connection ? t("modelSettings.connection") : (model.host ?? t("modelSettings.providerAddress")),
    ...(model.apiKeySet || model.connection ? [] : [t("modelSettings.noKey")]),
  ].join(" · ");

  return (
    <li className="grid grid-cols-[auto_minmax(0,1fr)] items-center gap-x-3 gap-y-1.5 border-b py-2.5 last:border-b-0 sm:grid-cols-[auto_minmax(0,1fr)_auto]">
      {model.private ? (
        <Lock aria-hidden="true" className="size-4 text-ok" />
      ) : (
        <Globe aria-hidden="true" className="size-4 text-busy" />
      )}
      <span className="grid min-w-0 gap-0.5">
        <span className="flex min-w-0 items-center gap-2">
          <span className="truncate font-mono text-sm">{model.name}</span>
          {model.default && <Badge tone="accent">{t("modelSettings.default")}</Badge>}
        </span>
        <span className="text-xs wrap-anywhere text-muted">
          <span className="sr-only">
            {model.private ? t("model.privateShort") : t("model.externalShort")},{" "}
          </span>
          {details}
        </span>
      </span>
      <span className="col-span-2 flex flex-wrap items-center justify-end gap-1 sm:col-span-1">
        <Button size="sm" variant="ghost" pending={checking} onClick={check}>
          {t("modelSettings.check")}
        </Button>
        <Button size="sm" variant="ghost" onClick={onEdit}>
          {t("modelSettings.edit")}
        </Button>
        {!model.default && (
          <Button size="sm" variant="ghost" pending={defaulting} onClick={makeDefault}>
            {t("modelSettings.makeDefault")}
          </Button>
        )}
        {/* The agent server keeps the default model: its agent profile works with it. */}
        {!model.default && (
          <Button
            size="icon-sm"
            variant="ghost"
            aria-label={t("modelSettings.remove", { name: model.name })}
            onClick={() => setRemoving(true)}
          >
            <Trash2 aria-hidden="true" className="size-4" />
          </Button>
        )}
      </span>
      <ConfirmDialog
        open={removing}
        onOpenChange={setRemoving}
        title={t("modelSettings.removeTitle", { name: model.name })}
        description={t("modelSettings.removeDescription")}
        confirmLabel={t("modelSettings.removeConfirm")}
        onConfirm={remove}
      />
    </li>
  );
}

interface ModelValues extends Record<string, unknown> {
  name: string;
  model: string;
  baseUrl: string;
  apiKey: string;
  timeout: string;
  numRetries: string;
  maxInputTokens: string;
  makeDefault: boolean;
}

const optionalNumber = (value: string): number | null => (value.trim() === "" ? null : Number(value.trim()));

function ModelDialog({
  model,
  firstDefault,
  taken,
  onClose,
}: {
  /** Null adds a model. */
  model: StudioModelSetting | null;
  /** No model is the default yet: a new one becomes it unless unticked. */
  firstDefault: boolean;
  taken: string[];
  onClose: () => void;
}) {
  const { t } = useTranslation(["studio", "common"]);
  const queryClient = useQueryClient();
  const linked = model?.connection === true;
  // What the model answered the check, when it refused: the next submit saves anyway.
  const [refusal, setRefusal] = useState<string | null>(null);
  const skipCheck = useRef(false);

  const integer = (value: string, min: number, max: number, optional: boolean) => {
    const trimmed = value.trim();
    if (trimmed === "") {
      return optional ? undefined : t("modelSettings.required");
    }
    const parsed = Number(trimmed);
    return /^\d+$/.test(trimmed) && parsed >= min && parsed <= max
      ? undefined
      : t("modelSettings.integerInvalid", { min, max });
  };

  const form = useForm<ModelValues>({
    t,
    initialValues: {
      name: model?.name ?? "",
      model: model?.model ?? "",
      baseUrl: model?.baseUrl ?? "",
      apiKey: "",
      timeout: model === null ? NEW_TIMEOUT : model.timeout === null ? "" : String(model.timeout),
      numRetries: model === null ? NEW_RETRIES : String(model.numRetries ?? 5),
      maxInputTokens: model?.maxInputTokens == null ? "" : String(model.maxInputTokens),
      makeDefault: model === null && firstDefault,
    },
    validate: (values) => {
      const errors: Partial<Record<keyof ModelValues, string>> = {};
      if (model === null) {
        const name = values.name.trim();
        if (name === "") {
          errors.name = t("modelSettings.required");
        } else if (!NAME.test(name)) {
          errors.name = t("modelSettings.nameInvalid");
        } else if (taken.includes(name)) {
          errors.name = t("modelSettings.nameTaken");
        }
      }
      if (values.model.trim() === "") {
        errors.model = t("modelSettings.required");
      } else if (/\s/.test(values.model.trim())) {
        errors.model = t("modelSettings.modelInvalid");
      }
      if (!linked && values.baseUrl.trim() !== "" && !/^https?:\/\/[^\s/]+/i.test(values.baseUrl.trim())) {
        errors.baseUrl = t("modelSettings.baseUrlInvalid");
      }
      const timeout = integer(values.timeout, 1, 86_400, true);
      const numRetries = integer(values.numRetries, 0, 20, false);
      const maxInputTokens = integer(values.maxInputTokens, 1_000, 10_000_000, true);
      return {
        ...errors,
        ...(timeout === undefined ? {} : { timeout }),
        ...(numRetries === undefined ? {} : { numRetries }),
        ...(maxInputTokens === undefined ? {} : { maxInputTokens }),
      };
    },
    onSubmit: async (values) => {
      const name = model?.name ?? values.name.trim();
      const request: SaveStudioModelRequest = {
        model: values.model.trim(),
        // A provider connection holds the key and the address: they are not the panel's to send.
        ...(linked ? {} : { baseUrl: values.baseUrl.trim() === "" ? null : values.baseUrl.trim() }),
        ...(linked || values.apiKey.trim() === "" ? {} : { apiKey: values.apiKey.trim() }),
        timeout: optionalNumber(values.timeout),
        numRetries: Number(values.numRetries.trim()),
        maxInputTokens: optionalNumber(values.maxInputTokens),
      };
      if (!skipCheck.current) {
        const answer = await studioApi.checkModel(name, request);
        if (!answer.ok) {
          setRefusal(answer.message ?? "");
          return;
        }
      }
      skipCheck.current = false;
      await studioApi.saveModel(name, { ...request, ...(values.makeDefault ? { makeDefault: true } : {}) });
      await refreshModels(queryClient);
      toast.success(
        model === null ? t("modelSettings.added", { name }) : t("modelSettings.changed", { name }),
      );
      onClose();
    },
  });

  const saveAnyway = () => {
    skipCheck.current = true;
    void form.handleSubmit().finally(() => {
      skipCheck.current = false;
    });
  };

  return (
    <Dialog
      open
      onOpenChange={(open) => !open && !form.pending && onClose()}
      title={
        model === null ? t("modelSettings.addTitle") : t("modelSettings.editTitle", { name: model.name })
      }
      description={t("modelSettings.dialogDescription")}
      onSubmit={(event) => {
        setRefusal(null);
        void form.handleSubmit(event);
      }}
      footer={
        <>
          <Button variant="ghost" onClick={onClose} disabled={form.pending}>
            {t("common:actions.cancel")}
          </Button>
          {refusal !== null && (
            <Button onClick={saveAnyway} disabled={form.pending}>
              {t("modelSettings.saveAnyway")}
            </Button>
          )}
          <Button type="submit" variant="primary" pending={form.pending}>
            {t("modelSettings.save")}
          </Button>
        </>
      }
    >
      <div className="grid gap-4">
        {form.banner && <FormBanner>{form.banner}</FormBanner>}
        {model === null && (
          <Field label={t("modelSettings.name")} hint={t("modelSettings.nameHint")} error={form.errors.name}>
            <Input
              {...form.field("name")}
              mono
              placeholder="qwen-35b"
              autoComplete="off"
              spellCheck={false}
            />
          </Field>
        )}
        <Field label={t("modelSettings.model")} hint={t("modelSettings.modelHint")} error={form.errors.model}>
          <Input
            {...form.field("model")}
            mono
            placeholder="openai/Qwen/Qwen3.6-35B-A3B"
            autoComplete="off"
            spellCheck={false}
          />
        </Field>
        {linked ? (
          <p className="text-sm text-muted">{t("modelSettings.connectionNote")}</p>
        ) : (
          <>
            <Field
              label={t("modelSettings.baseUrl")}
              hint={t("modelSettings.baseUrlHint")}
              error={form.errors.baseUrl}
              optional
            >
              <Input
                {...form.field("baseUrl")}
                mono
                placeholder="https://ai-gateway.example.com/v1"
                autoComplete="off"
                spellCheck={false}
              />
            </Field>
            <Field
              label={t("modelSettings.apiKey")}
              hint={model?.apiKeySet === true ? t("modelSettings.apiKeyKeep") : t("modelSettings.apiKeyHint")}
              error={form.errors.apiKey}
              optional
            >
              <PasswordInput
                {...form.field("apiKey")}
                autoComplete="new-password"
                spellCheck={false}
                placeholder={model?.apiKeySet === true ? t("modelSettings.apiKeyKeepPlaceholder") : undefined}
              />
            </Field>
          </>
        )}
        <div className="grid gap-4 sm:grid-cols-2">
          <Field
            label={t("modelSettings.timeout")}
            hint={t("modelSettings.timeoutHint")}
            error={form.errors.timeout}
            optional
          >
            <Input {...form.field("timeout")} mono inputMode="numeric" autoComplete="off" />
          </Field>
          <Field
            label={t("modelSettings.retries")}
            hint={t("modelSettings.retriesHint")}
            error={form.errors.numRetries}
          >
            <Input {...form.field("numRetries")} mono inputMode="numeric" autoComplete="off" />
          </Field>
        </div>
        <Field
          label={t("modelSettings.maxInputTokens")}
          hint={t("modelSettings.maxInputTokensHint")}
          error={form.errors.maxInputTokens}
          optional
        >
          <Input
            {...form.field("maxInputTokens")}
            mono
            inputMode="numeric"
            placeholder="262144"
            autoComplete="off"
          />
        </Field>
        {model?.default !== true && (
          <Switch
            label={t("modelSettings.makeDefaultLabel")}
            hint={t("modelSettings.makeDefaultHint")}
            checked={form.values.makeDefault}
            onCheckedChange={(makeDefault) => form.set("makeDefault", makeDefault)}
          />
        )}
        {refusal !== null && (
          // Next to the buttons it answers, where someone who just pressed Save is looking.
          <div ref={(banner) => banner?.scrollIntoView({ block: "nearest" })}>
            <FormBanner>
              <span className="wrap-anywhere">{t("modelSettings.checkRefused", { message: refusal })}</span>
            </FormBanner>
          </div>
        )}
      </div>
    </Dialog>
  );
}
