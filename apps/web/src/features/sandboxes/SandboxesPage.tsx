import {
  MAX_SANDBOX_HOURS,
  MAX_SANDBOXES,
  type Sandbox,
  type SandboxList,
  type SandboxModel,
  type SandboxRules,
  type SandboxState,
} from "@opsifier/contract";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { Plus, SlidersHorizontal, Trash2 } from "lucide-react";
import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { formatBytes, formatDateTime } from "../../lib/format";
import { errorMessage, useForm } from "../../lib/forms";
import {
  Badge,
  type BadgeTone,
  Button,
  ConfirmDialog,
  ErrorState,
  Field,
  FormBanner,
  Input,
  SectionIntro,
  Skeleton,
  Switch,
  Table,
  TBody,
  TD,
  TH,
  THead,
  Tooltip,
  TR,
  toast,
} from "../../ui";
import { useServerName } from "../nodes/servers";
import { formatUntil } from "../project-expiry/api";
import { refreshSandboxes, sandboxesApi, sandboxesQuery } from "./api";
import { MakeDialog, ModelDialog } from "./dialogs";

const COUNTS = ["limit", "defaultHours", "maxHours"] as const;
const MOST = { limit: MAX_SANDBOXES, defaultHours: MAX_SANDBOX_HOURS, maxHours: MAX_SANDBOX_HOURS };

const valuesOf = ({ on, limit, defaultHours, maxHours }: SandboxRules) => ({
  on,
  limit: String(limit),
  defaultHours: String(defaultHours),
  maxHours: String(maxHours),
});

function RulesForm({ rules }: { rules: SandboxRules }) {
  const { t } = useTranslation(["sandboxes", "common"]);
  const queryClient = useQueryClient();
  const form = useForm({
    t,
    initialValues: valuesOf(rules),
    validate: (values) => {
      const errors: Partial<Record<(typeof COUNTS)[number], string>> = {};
      for (const name of COUNTS) {
        const value = Number(values[name]);
        if (!Number.isInteger(value) || value < 1 || value > MOST[name]) {
          errors[name] = t("errors.whole", { max: MOST[name] });
        }
      }
      if (errors.maxHours === undefined && Number(values.defaultHours) > Number(values.maxHours)) {
        errors.defaultHours ??= t("errors.tooLong");
      }
      return errors;
    },
    onSubmit: async (values) => {
      const wanted = { on: values.on, limit: Number(values.limit) };
      const hours = { defaultHours: Number(values.defaultHours), maxHours: Number(values.maxHours) };
      // Only what was changed here: of the rest, somebody may have decided otherwise since this page was read.
      const change = Object.fromEntries(
        Object.entries({ ...wanted, ...hours }).filter(
          ([name, value]) => value !== rules[name as keyof SandboxRules],
        ),
      );
      const isChanged = Object.keys(change).length > 0;
      if (isChanged) {
        await sandboxesApi.save(change);
      }
      await refreshSandboxes(queryClient);
      toast.success(t(isChanged ? "panel.saved" : "panel.same"));
    },
  });
  const { reset } = form;
  const { on, limit, defaultHours, maxHours } = rules;
  // Each time the list is read again, and only when these are not what they were.
  useEffect(
    () => reset(valuesOf({ on, limit, defaultHours, maxHours })),
    [on, limit, defaultHours, maxHours, reset],
  );

  return (
    <form onSubmit={form.handleSubmit} className="grid max-w-[640px] gap-5">
      {form.banner && <FormBanner>{form.banner}</FormBanner>}
      <Switch
        label={t("panel.switch")}
        hint={t("panel.switchHint")}
        checked={form.values.on}
        onCheckedChange={(next) => form.set("on", next)}
      />
      <div className="grid items-start gap-4 sm:grid-cols-3">
        {COUNTS.map((name) => (
          <Field
            key={name}
            label={t(`panel.${name}`)}
            error={form.errors[name]}
            hint={t(`panel.${name}Hint`, { max: MOST[name] })}
          >
            <Input {...form.field(name)} inputMode="numeric" />
          </Field>
        ))}
      </div>
      <div>
        <Button type="submit" variant="primary" pending={form.pending}>
          {t("panel.save")}
        </Button>
      </div>
    </form>
  );
}

function ModelRow({
  model,
  onEdit,
  onRemove,
}: {
  model: SandboxModel;
  onEdit: () => void;
  onRemove: () => void;
}) {
  const { t, i18n } = useTranslation("sandboxes");
  const nameOf = useServerName();
  const { project, node, memoryMb, cpus, problem } = model;
  return (
    <TR>
      <TD>
        <Link
          to="/projects/$project"
          params={{ project }}
          className="font-mono text-sm whitespace-nowrap hover:underline"
        >
          {project}
        </Link>
      </TD>
      <TD className="text-xs text-muted">
        {problem === "several_servers" || problem === "empty" ? "–" : nameOf(node)}
      </TD>
      <TD className="text-xs whitespace-nowrap text-muted">
        {t("models.limits", {
          memory: formatBytes(memoryMb * 1024 * 1024),
          cpus: cpus.toLocaleString(i18n.language),
        })}
      </TD>
      <TD className="py-2">
        <Badge tone={problem === null ? "ok" : "bad"}>
          {t(problem === null ? "models.fits" : "models.unfit")}
        </Badge>
        {problem !== null && <p className="mt-1 text-xs text-muted">{t(`problems.${problem}`)}</p>}
      </TD>
      <TD className="text-right whitespace-nowrap">
        <Tooltip content={t("models.editShort")}>
          <Button size="icon-sm" variant="ghost" aria-label={t("models.edit", { project })} onClick={onEdit}>
            <SlidersHorizontal aria-hidden="true" className="size-4" />
          </Button>
        </Tooltip>
        <Tooltip content={t("models.remove")}>
          <Button
            size="icon-sm"
            variant="ghost"
            aria-label={t("models.removeOne", { project })}
            onClick={onRemove}
          >
            <Trash2 aria-hidden="true" className="size-4" />
          </Button>
        </Tooltip>
      </TD>
    </TR>
  );
}

function Models({ models }: { models: readonly SandboxModel[] }) {
  const { t } = useTranslation("sandboxes");
  const queryClient = useQueryClient();
  const [editing, setEditing] = useState<{ open: boolean; model: SandboxModel | null }>({
    open: false,
    model: null,
  });
  const [removing, setRemoving] = useState<string | null>(null);
  const leaveOut = async () => {
    if (removing !== null) {
      await sandboxesApi.leaveOut(removing);
      await refreshSandboxes(queryClient);
      toast.success(t("models.removed", { project: removing }));
    }
  };
  return (
    <section className="grid grid-cols-1 gap-3" aria-label={t("models.title")}>
      <div className="flex flex-wrap items-start justify-between gap-3">
        <SectionIntro pictogram="template" title={t("models.title")} description={t("models.hint")} />
        <Button
          icon={<Plus aria-hidden="true" className="size-4" />}
          onClick={() => setEditing({ open: true, model: null })}
        >
          {t("models.add")}
        </Button>
      </div>
      {models.length === 0 ? (
        <p className="text-sm text-muted">{t("models.none")}</p>
      ) : (
        <Table>
          <THead>
            <TR>
              <TH>{t("models.project")}</TH>
              <TH>{t("models.server")}</TH>
              <TH>{t("models.each")}</TH>
              <TH>{t("list.state")}</TH>
              <TH>
                <span className="sr-only">{t("models.edits")}</span>
              </TH>
            </TR>
          </THead>
          <TBody>
            {models.map((model) => (
              <ModelRow
                key={model.project}
                model={model}
                onEdit={() => setEditing({ open: true, model })}
                onRemove={() => setRemoving(model.project)}
              />
            ))}
          </TBody>
        </Table>
      )}
      <ModelDialog
        model={editing.model}
        chosen={models.map(({ project }) => project)}
        open={editing.open}
        onOpenChange={(open) => setEditing((current) => ({ ...current, open }))}
      />
      <ConfirmDialog
        open={removing !== null}
        onOpenChange={(open) => !open && setRemoving(null)}
        title={t("models.removeTitle", { project: removing ?? "" })}
        description={t("models.removeHint")}
        confirmLabel={t("models.remove")}
        tone="primary"
        onConfirm={leaveOut}
      />
    </section>
  );
}

const TONES: Record<SandboxState, BadgeTone> = {
  making: "busy",
  ready: "ok",
  failed: "bad",
  ending: "busy",
  ended: "off",
};

function SandboxRow({ sandbox, onEnd }: { sandbox: Sandbox; onEnd: () => void }) {
  const { t, i18n } = useTranslation("sandboxes");
  const { project, model, state, error, madeBy, expiresAt, endedAt } = sandbox;
  return (
    <TR>
      <TD>
        {endedAt === null ? (
          <Link
            to="/projects/$project"
            params={{ project }}
            className="font-mono text-sm whitespace-nowrap hover:underline"
          >
            {project}
          </Link>
        ) : (
          <span className="font-mono text-sm whitespace-nowrap text-muted">{project}</span>
        )}
      </TD>
      <TD mono className="whitespace-nowrap text-muted">
        {model}
      </TD>
      <TD className="py-2">
        <Badge tone={TONES[state]}>{t(`states.${state}`)}</Badge>
        {error !== null && <p className="mt-1 text-xs text-muted">{error}</p>}
      </TD>
      <TD className="text-xs text-muted">{madeBy}</TD>
      <TD className="text-xs whitespace-nowrap text-muted">
        <span title={formatDateTime(endedAt ?? expiresAt, i18n.language)}>
          {formatUntil(endedAt ?? expiresAt, i18n.language)}
        </span>
      </TD>
      <TD className="text-right">
        {(state === "making" || state === "ready") && (
          <Tooltip content={t("list.remove")}>
            <Button
              size="icon-sm"
              variant="ghost"
              aria-label={t("list.removeOne", { project })}
              onClick={onEnd}
            >
              <Trash2 aria-hidden="true" className="size-4" />
            </Button>
          </Tooltip>
        )}
      </TD>
    </TR>
  );
}

function Sandboxes({ list: { rules, models, sandboxes } }: { list: SandboxList }) {
  const { t } = useTranslation("sandboxes");
  const queryClient = useQueryClient();
  const [making, setMaking] = useState(false);
  const [ending, setEnding] = useState<Sandbox | null>(null);
  const fit = models.filter(({ problem }) => problem === null).map(({ project }) => project);
  const end = async () => {
    if (ending !== null) {
      await sandboxesApi.end(ending.id);
      await refreshSandboxes(queryClient);
      toast.success(t("list.removing", { project: ending.project }));
    }
  };
  return (
    <section className="grid grid-cols-1 gap-3" aria-label={t("list.title")}>
      <div className="flex flex-wrap items-start justify-between gap-3">
        <SectionIntro pictogram="duplicate" title={t("list.title")} description={t("list.hint")} />
        {rules.on && fit.length > 0 && (
          <Button icon={<Plus aria-hidden="true" className="size-4" />} onClick={() => setMaking(true)}>
            {t("list.make")}
          </Button>
        )}
      </div>
      {sandboxes.length === 0 ? (
        <p className="text-sm text-muted">{t("list.none")}</p>
      ) : (
        <Table>
          <THead>
            <TR>
              <TH>{t("list.project")}</TH>
              <TH>{t("list.model")}</TH>
              <TH>{t("list.state")}</TH>
              <TH>{t("list.madeBy")}</TH>
              <TH>{t("list.ends")}</TH>
              <TH>
                <span className="sr-only">{t("list.remove")}</span>
              </TH>
            </TR>
          </THead>
          <TBody>
            {sandboxes.map((sandbox) => (
              <SandboxRow key={sandbox.id} sandbox={sandbox} onEnd={() => setEnding(sandbox)} />
            ))}
          </TBody>
        </Table>
      )}
      <MakeDialog models={fit} rules={rules} open={making} onOpenChange={setMaking} />
      <ConfirmDialog
        open={ending !== null}
        onOpenChange={(open) => !open && setEnding(null)}
        title={t("list.removeTitle", { project: ending?.project ?? "" })}
        description={t("list.removeHint", { model: ending?.model ?? "" })}
        confirmLabel={t("list.remove")}
        onConfirm={end}
      />
    </section>
  );
}

/** Whether programs may have projects copied to try something in, which ones, and the copies there are. */
export function SandboxesPage() {
  const { t } = useTranslation(["sandboxes", "common"]);
  const { data, isPending, isError, error, refetch } = useQuery(sandboxesQuery);
  return (
    <div className="grid grid-cols-[minmax(0,1fr)] gap-8 px-4 py-6 md:px-6 lg:px-8">
      <section className="grid grid-cols-1 gap-4" aria-label={t("title")}>
        <SectionIntro pictogram="box" title={t("title")} description={t("description")} />
        {isPending ? (
          <Skeleton className="h-40" />
        ) : isError ? (
          <ErrorState message={errorMessage(error, t)} onRetry={() => refetch()} />
        ) : (
          <RulesForm rules={data.rules} />
        )}
      </section>
      {data !== undefined && (
        <>
          <Models models={data.models} />
          <Sandboxes list={data} />
        </>
      )}
    </div>
  );
}
