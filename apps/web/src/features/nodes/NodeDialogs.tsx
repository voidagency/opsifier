import {
  type ManagedNode,
  type NodeCommand,
  nodeAddress,
  nodeName,
  nodePort,
  type RemovedNode,
  serverLabel,
  serverPlace,
} from "@opsifier/contract";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { formatTimeOfDay } from "../../lib/format";
import { useForm } from "../../lib/forms";
import {
  Button,
  ConfirmDialog,
  CopyButton,
  Dialog,
  Field,
  FormBanner,
  Input,
  Lamp,
  stateFromNode,
  toast,
} from "../../ui";
import { imageBuildersQuery, imagesKey } from "../images/api";
import { projectsKey } from "../projects/api";
import { purposeQuery } from "../server-purpose/api";
import { hasAccessToGive, useAccessOf } from "./AccessDialog";
import { nodesApi, nodesKey, nodesQuery } from "./api";
import { chooseNode, useChosenNode } from "./chosen";
import { NodeProblem } from "./NodeProblem";
import { useServerName } from "./servers";

const COMMAND_REFRESH_MS = 2_000;

/** A command to run on another server: whole, whatever its length, with a button that copies it. */
function CommandToRun({ command, copyLabel }: { command: string; copyLabel: string }) {
  return (
    <div className="flex items-start gap-1 rounded-sm bg-wash py-1.5 pr-1.5 pl-3">
      <code className="min-w-0 flex-1 py-1 font-mono text-xs break-all select-all">{command}</code>
      <CopyButton value={command} label={copyLabel} />
    </div>
  );
}

/** Names a new node, or changes the name and the address of one. */
export function NodeFormDialog({
  node,
  open,
  onOpenChange,
  onCommand,
}: {
  /** The one to change. A new one with null. */
  node: ManagedNode | null;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** The command of a new one. */
  onCommand?: (command: NodeCommand) => void;
}) {
  const { t } = useTranslation(["nodes", "common"]);
  const queryClient = useQueryClient();
  const chosen = useChosenNode();
  const stored = {
    name: node?.name ?? "",
    place: node?.place ?? "",
    address: node?.details?.address ?? "",
    port: node?.details?.port == null ? "" : String(node.details.port),
  };

  const form = useForm({
    t,
    initialValues: stored,
    validate: ({ name, place, address, port }) => ({
      name:
        name === ""
          ? t("form.nameRequired")
          : nodeName.safeParse(name).success
            ? undefined
            : t("form.nameInvalid"),
      place: serverPlace.safeParse(place).success ? undefined : t("form.placeInvalid"),
      address:
        address === "" || nodeAddress.safeParse(address).success ? undefined : t("form.addressInvalid"),
      port: port === "" || nodePort.safeParse(port).success ? undefined : t("form.portInvalid"),
    }),
    onSubmit: async ({ name, place, address, port }) => {
      const reach = {
        ...(place.trim() === stored.place ? {} : { place }),
        ...(address.trim() === "" || address === stored.address ? {} : { address }),
        ...(port.trim() === "" || port === stored.port ? {} : { port: Number(port) }),
      };
      if (node === null) {
        const command = await nodesApi.add({ name, ...reach });
        await queryClient.invalidateQueries({ queryKey: nodesKey });
        onOpenChange(false);
        onCommand?.(command);
        return;
      }
      const change = { ...(name === node.name ? {} : { name }), ...reach };
      if (Object.keys(change).length > 0) {
        await nodesApi.update(node.name, change);
        if (chosen === node.name) {
          chooseNode(name);
        }
        await Promise.all([
          queryClient.invalidateQueries({ queryKey: nodesKey }),
          queryClient.invalidateQueries({ queryKey: projectsKey }),
        ]);
      }
      onOpenChange(false);
      toast.success(t("form.saved"));
    },
  });

  // biome-ignore lint/correctness/useExhaustiveDependencies: each opening starts from what is stored
  useEffect(() => {
    if (open) {
      form.reset(stored);
    }
  }, [open]);

  return (
    <Dialog
      open={open}
      onOpenChange={onOpenChange}
      size="sm"
      title={node === null ? t("form.addTitle") : t("form.editTitle", { node: node.name })}
      description={node === null ? t("form.addDescription") : undefined}
      onSubmit={form.handleSubmit}
      footer={
        <>
          <Button variant="ghost" onClick={() => onOpenChange(false)}>
            {t("common:actions.cancel")}
          </Button>
          <Button type="submit" variant="primary" pending={form.pending}>
            {node === null ? t("form.submitAdd") : t("form.submitEdit")}
          </Button>
        </>
      }
    >
      <div className="grid gap-4">
        {form.banner && <FormBanner>{form.banner}</FormBanner>}
        <Field label={t("form.name")} hint={t("form.nameHint")} error={form.errors.name}>
          <Input {...form.field("name")} mono autoFocus autoComplete="off" spellCheck={false} />
        </Field>
        <Field label={t("form.place")} hint={t("form.placeHint")} error={form.errors.place} optional>
          <Input {...form.field("place")} autoComplete="off" />
        </Field>
        <div className="grid items-start gap-4 sm:grid-cols-[minmax(0,1fr)_9rem]">
          <Field
            label={t("form.address")}
            hint={t("form.addressHint")}
            error={form.errors.address}
            optional={node === null}
          >
            <Input
              {...form.field("address")}
              mono
              autoComplete="off"
              autoCapitalize="none"
              spellCheck={false}
            />
          </Field>
          <Field
            label={t("form.port")}
            hint={t("form.portHint")}
            error={form.errors.port}
            optional={node === null}
          >
            <Input {...form.field("port")} mono inputMode="numeric" autoComplete="off" />
          </Field>
        </div>
      </div>
    </Dialog>
  );
}

/** What people call the panel's own server, and where it is. */
export function MainServerDialog({
  open,
  onOpenChange,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const { t } = useTranslation(["nodes", "common"]);
  const queryClient = useQueryClient();
  const { data } = useQuery(nodesQuery);
  const stored = { label: data?.main.label ?? "", place: data?.main.place ?? "" };
  const form = useForm({
    t,
    initialValues: stored,
    validate: ({ label, place }) => ({
      label: serverLabel.safeParse(label).success ? undefined : t("form.labelInvalid"),
      place: serverPlace.safeParse(place).success ? undefined : t("form.placeInvalid"),
    }),
    onSubmit: async (values) => {
      await nodesApi.updateMain(values);
      await queryClient.invalidateQueries({ queryKey: nodesKey });
      onOpenChange(false);
      toast.success(t("form.saved"));
    },
  });

  // biome-ignore lint/correctness/useExhaustiveDependencies: each opening starts from what is stored
  useEffect(() => {
    if (open) {
      form.reset(stored);
    }
  }, [open]);

  return (
    <Dialog
      open={open}
      onOpenChange={onOpenChange}
      size="sm"
      title={t("form.editTitle", { node: data?.main.label ?? t("main") })}
      onSubmit={form.handleSubmit}
      footer={
        <>
          <Button variant="ghost" onClick={() => onOpenChange(false)}>
            {t("common:actions.cancel")}
          </Button>
          <Button type="submit" variant="primary" pending={form.pending}>
            {t("form.submitEdit")}
          </Button>
        </>
      }
    >
      <div className="grid gap-4">
        {form.banner && <FormBanner>{form.banner}</FormBanner>}
        <Field label={t("form.name")} hint={t("form.labelHint")} error={form.errors.label} optional>
          <Input {...form.field("label")} autoFocus autoComplete="off" placeholder={t("main")} />
        </Field>
        <Field label={t("form.place")} hint={t("form.placeHint")} error={form.errors.place} optional>
          <Input {...form.field("place")} autoComplete="off" />
        </Field>
      </div>
    </Dialog>
  );
}

/** The sites of a server stay closed until somebody says what it is for. One that joins again may know. */
function PurposeToChoose({ node, onChoose }: { node: string; onChoose: () => void }) {
  const { t } = useTranslation("nodes");
  const { data } = useQuery(purposeQuery(node));
  if (data === undefined || data.purpose !== null) {
    return null;
  }
  return (
    <div className="grid justify-items-start gap-2 text-sm">
      <p>{t("command.purpose")}</p>
      <Button size="sm" onClick={onChoose}>
        {t("command.choosePurpose")}
      </Button>
    </div>
  );
}

/** The command that adds a server, then what comes of it as the server joins. */
export function NodeCommandDialog({
  issued,
  onClose,
  onGive,
}: {
  issued: NodeCommand;
  onClose: () => void;
  /** Leaves for the choice of what it may use of this panel's own. */
  onGive: (node: ManagedNode) => void;
}) {
  const { t, i18n } = useTranslation("nodes");
  const navigate = useNavigate();
  const accessOf = useAccessOf();
  const { data } = useQuery({ ...nodesQuery, refetchInterval: COMMAND_REFRESH_MS });
  const node = data?.nodes.find(({ id }) => id === issued.node.id) ?? issued.node;
  const connected = node.status === "connected";
  const answered = connected || node.status === "connecting";

  return (
    <Dialog
      open
      onOpenChange={(open) => !open && onClose()}
      title={t("command.title", { node: node.name })}
      description={t("command.description")}
      footer={
        <Button variant={connected ? "primary" : "secondary"} onClick={onClose}>
          {connected ? t("command.done") : t("command.later")}
        </Button>
      }
    >
      <div className="grid grid-cols-[minmax(0,1fr)] gap-4">
        <section aria-label={t("command.label")} className="grid grid-cols-[minmax(0,1fr)] gap-1.5">
          <CommandToRun command={issued.command} copyLabel={t("command.copy")} />
          <p className="text-xs text-muted">
            {t("command.once", { when: formatTimeOfDay(issued.expiresAt, i18n.language) })}
          </p>
        </section>
        <div className="grid gap-1.5 text-sm">
          <p>{t("command.does")}</p>
          <p>{t("command.needs")}</p>
        </div>
        <p role="status" className="border-t pt-4 text-sm font-medium">
          <Lamp
            state={answered ? stateFromNode(node.status) : "progress"}
            size="md"
            showLabel
            className="[&>span]:text-sm"
            label={
              connected
                ? t("command.connected", { node: node.name })
                : t(answered ? "command.connecting" : "command.waiting")
            }
          />
        </p>
        <NodeProblem node={node} />
        {connected && (
          <PurposeToChoose
            node={node.name}
            onChoose={() => {
              chooseNode(node.name);
              onClose();
              void navigate({ to: "/settings/server/purpose" });
            }}
          />
        )}
        {connected && hasAccessToGive(node) && accessOf(node).length === 0 && (
          <div className="grid justify-items-start gap-2 text-sm">
            <p>{t("access.offer")}</p>
            <Button
              size="sm"
              onClick={() => {
                onClose();
                onGive(node);
              }}
            >
              {t("access.menu")}
            </Button>
          </div>
        )}
      </div>
    </Dialog>
  );
}

/** What becomes of the images that the server builds, once it is gone. */
function useImagesLeft(server: string): string[] {
  const { t } = useTranslation("nodes");
  const nameOf = useServerName();
  const { data } = useQuery({ ...imageBuildersQuery, refetchInterval: false });
  const builder = data?.items.find((each) => each.server === server);
  if (builder === undefined) {
    return [];
  }
  const { isDefault, heir, images } = builder;
  return [
    ...(!isDefault ? [] : [heir === null ? t("remove.noHeir") : t("remove.heir", { server: nameOf(heir) })]),
    ...(images === 0 ? [] : [t("remove.images", { count: images })]),
  ];
}

/** Lets go of a node, then says what is left to do on the server itself. */
export function RemoveNodeDialog({ node, onClose }: { node: ManagedNode; onClose: () => void }) {
  const { t, i18n } = useTranslation("nodes");
  const queryClient = useQueryClient();
  const access = useAccessOf()(node);
  const images = useImagesLeft(node.name);
  const [removed, setRemoved] = useState<RemovedNode | null>(null);

  if (removed === null) {
    return (
      <ConfirmDialog
        open
        onOpenChange={(open) => !open && onClose()}
        title={t("remove.title", { node: node.name })}
        description={
          access.length === 0
            ? t("remove.description")
            : `${t("remove.description")} ${t("remove.access", {
                what: new Intl.ListFormat(i18n.language).format(access),
              })}`
        }
        confirmLabel={t("remove.confirm")}
        confirmText={node.name}
        onConfirm={async () => {
          setRemoved(await nodesApi.remove(node.name, node.name));
          await Promise.all([
            queryClient.invalidateQueries({ queryKey: nodesKey }),
            queryClient.invalidateQueries({ queryKey: projectsKey }),
            queryClient.invalidateQueries({ queryKey: imagesKey }),
          ]);
          // Not closed yet: what to run on the server is shown next.
          return false;
        }}
      >
        {images.length > 0 && <p className="text-sm">{images.join(" ")}</p>}
      </ConfirmDialog>
    );
  }
  return (
    <Dialog
      open
      onOpenChange={(open) => !open && onClose()}
      title={t("remove.doneTitle", { node: node.name })}
      footer={
        <Button variant="primary" onClick={onClose}>
          {t("command.done")}
        </Button>
      }
    >
      <div className="grid grid-cols-[minmax(0,1fr)] gap-3 text-sm">
        {removed.leaveCommand === null ? (
          <p>{t("remove.never")}</p>
        ) : (
          <>
            {removed.keyRemoved ? (
              <p>{t("remove.keyRemoved")}</p>
            ) : (
              <FormBanner tone="warning">
                {t("remove.keyLeft")} {access.length > 0 && t("remove.accessLeft")}
              </FormBanner>
            )}
            <p>{t("remove.leave")}</p>
            <CommandToRun command={removed.leaveCommand} copyLabel={t("remove.copyLeave")} />
          </>
        )}
      </div>
    </Dialog>
  );
}
