import type { ManagedNode, NodeCredentials } from "@opsifier/contract";
import { useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { useForm } from "../../lib/forms";
import { Button, Checkbox, Dialog, FormBanner, toast } from "../../ui";
import { nodesApi, nodesKey } from "./api";
import { useNamed } from "./BringInDialog";

const NOTHING: NodeCredentials = { github: null, destinations: [] };

/** Whether this panel has a GitHub account or a destination a server could be given. */
export const hasAccessToGive = ({ details }: ManagedNode): boolean =>
  details !== null && (details.credentials.github !== null || details.credentials.destinations.length > 0);

/** What a server was given of this panel's own, by name. */
export function useAccessOf(): (node: ManagedNode) => string[] {
  const { t } = useTranslation("nodes");
  return ({ details }) => {
    const { github, destinations } = details?.credentials ?? NOTHING;
    return [
      ...(github?.given ? [t("access.github", { login: github.login })] : []),
      ...destinations.filter(({ given }) => given).map(({ name }) => name),
    ];
  };
}

/** The panel's own GitHub account and backup destinations, and which of them a server may use. */
export function AccessDialog({ node, onClose }: { node: ManagedNode; onClose: () => void }) {
  const { t } = useTranslation(["nodes", "common"]);
  const queryClient = useQueryClient();
  const named = useNamed();
  // As they were when this opened: the list behind it is read again all the while.
  const [{ github, destinations }] = useState(() => node.details?.credentials ?? NOTHING);
  const anything = github !== null || destinations.length > 0;

  const form = useForm({
    t,
    initialValues: {
      github: github?.given ?? false,
      destinations: destinations.filter(({ given }) => given).map(({ id }) => id),
    },
    onSubmit: async (values) => {
      await nodesApi.giveAccess(node.name, values);
      await queryClient.invalidateQueries({ queryKey: nodesKey });
      onClose();
      toast.success(t("access.saved", { node: node.name }));
    },
  });
  const { values, errors } = form;
  const stopping = destinations.filter(({ id, given }) => given && !values.destinations.includes(id));
  const takingBack = stopping.length > 0 || (github?.given === true && !values.github);

  return (
    <Dialog
      open
      onOpenChange={(open) => !open && onClose()}
      size="sm"
      title={t("access.title", { node: node.name })}
      description={anything ? t("access.description") : undefined}
      onSubmit={form.handleSubmit}
      footer={
        anything ? (
          <>
            <Button variant="ghost" onClick={onClose}>
              {t("common:actions.cancel")}
            </Button>
            <Button type="submit" variant="primary" pending={form.pending}>
              {t("access.save")}
            </Button>
          </>
        ) : (
          <Button onClick={onClose}>{t("common:actions.close")}</Button>
        )
      }
    >
      {anything ? (
        <div className="grid gap-5">
          {form.banner && (
            <FormBanner>{[form.banner, errors.github, errors.destinations].join(" ")}</FormBanner>
          )}
          {github !== null && (
            <Checkbox
              label={t("access.account", { login: github.login })}
              hint={t("access.accountHint")}
              checked={values.github}
              onChange={(event) => form.set("github", event.currentTarget.checked)}
            />
          )}
          {destinations.length > 0 && (
            <fieldset className="grid gap-3">
              <legend className="mb-1 text-sm font-medium">{t("access.destinations")}</legend>
              <p className="text-xs text-muted">{t("access.destinationsHint")}</p>
              {destinations.map(({ id, name }) => (
                <Checkbox
                  key={id}
                  label={<span className="break-words">{name}</span>}
                  checked={values.destinations.includes(id)}
                  onChange={(event) =>
                    form.set(
                      "destinations",
                      event.currentTarget.checked
                        ? [...values.destinations, id]
                        : values.destinations.filter((other) => other !== id),
                    )
                  }
                />
              ))}
            </fieldset>
          )}
          {takingBack && (stopping.length > 0 || node.status !== "connected") && (
            <FormBanner tone="warning">
              {stopping.length > 0 && (
                <p>{t("access.stops", { names: named(stopping.map(({ name }) => name)) })}</p>
              )}
              {node.status !== "connected" && <p>{t("access.away")}</p>}
            </FormBanner>
          )}
        </div>
      ) : (
        <p className="text-sm">{t("access.nothing")}</p>
      )}
    </Dialog>
  );
}
