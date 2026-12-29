import type { ServiceRef } from "@opsifier/client";
import {
  type BasicAuthEntry,
  type BasicAuthException,
  type BasicAuthExceptionKind,
  type CreateBasicAuthExceptionRequest,
  createBasicAuthExceptionRequest,
  exemptMethods,
} from "@opsifier/contract";
import { useState } from "react";
import { useI18n } from "../../i18n/I18nProvider";
import { useCall, useMay, useServerQuery } from "../../state/use-server-query";
import { Banner, Button, Muted, Row, Section } from "../../ui/components";
import { Chips, copy, copySecret } from "../../ui/kit/controls";
import { ChoiceRows, TextField } from "../../ui/kit/fields";
import { confirm, showMenu } from "../../ui/kit/menu";
import { QueryPart } from "../../ui/kit/QueryPart";
import { PulledScreen } from "../../ui/kit/QueryScreen";
import { Rows } from "../../ui/kit/Rows";
import { Sheet } from "../../ui/kit/sheet";
import { showToast } from "../../ui/kit/toast";
import { serviceKey } from "./keys";

type Open = { kind: "person"; entry: BasicAuthEntry | null } | { kind: "exception" } | null;

/** Who gets into the sites of a service, and what gets in without a password. */
export function AccessPage({ target }: { target: ServiceRef }) {
  const { t } = useI18n();
  const may = useMay();
  const [open, setOpen] = useState<Open>(null);
  const people = useServerQuery(serviceKey("passwords", target), (api) => api.pages.passwords.list(target));
  const exceptions = useServerQuery(serviceKey("password-exceptions", target), (api) =>
    api.pages.passwords.exceptions(target),
  );
  const refresh = [serviceKey("passwords", target), serviceKey("password-exceptions", target)];
  const reveal = useCall((api, entry: BasicAuthEntry) => api.pages.passwords.reveal(target, entry.id), {
    onDone: ({ value }, entry) =>
      showMenu(
        t,
        [
          {
            label: t("pages.access.copyPassword"),
            icon: "copy-outline",
            onPress: () => copySecret(value, t("common.copied")),
          },
        ],
        `${entry.username} · ${value}`,
      ),
  });
  const remove = useCall((api, entry: BasicAuthEntry) => api.pages.passwords.remove(target, entry.id), {
    refresh,
    done: t("pages.access.removed"),
  });
  const ask = useCall(
    (api, exception: BasicAuthException) => api.pages.passwords.removeException(target, exception.id),
    { refresh, done: t("pages.access.removed") },
  );
  const said = (exception: BasicAuthException): string => {
    if (exception.kind === "domain") {
      return exception.domain ?? t("pages.access.domainGone");
    }
    return exception.kind === "method" ? `${exception.value} ${exception.path ?? ""}` : exception.value;
  };
  const openPerson = (entry: BasicAuthEntry) =>
    showMenu(
      t,
      [
        {
          label: t("pages.access.copyName"),
          icon: "person-outline",
          onPress: () => copy(entry.username, t("common.copied")),
        },
        may("revealPassword", target.project)
          ? {
              label: t("pages.access.show"),
              icon: "eye-outline",
              onPress: () =>
                entry.revealable ? reveal.mutate(entry) : showToast(t("pages.access.notKept"), "bad"),
            }
          : null,
        may("changePassword", target.project)
          ? {
              label: t("pages.access.change"),
              icon: "create-outline",
              onPress: () => setOpen({ kind: "person", entry }),
            }
          : null,
        may("removePassword", target.project)
          ? {
              label: t("pages.access.remove"),
              icon: "trash-outline",
              destructive: true,
              onPress: async () => {
                const sure = await confirm(t, {
                  title: t("pages.access.removeTitle", { username: entry.username }),
                  body: t("pages.access.removeText"),
                  action: t("pages.access.remove"),
                  destructive: true,
                });
                if (sure) {
                  remove.mutate(entry);
                }
              },
            }
          : null,
      ],
      entry.username,
    );
  const openException = async (exception: BasicAuthException) => {
    const sure = await confirm(t, {
      title: t("pages.access.exceptionRemoveTitle"),
      body: t("pages.access.exceptionRemoveText", { value: said(exception) }),
      action: t("pages.access.remove"),
      destructive: true,
    });
    if (sure) {
      ask.mutate(exception);
    }
  };
  // What gets by without the password means nothing while nobody is asked for one.
  const locked = (people.data?.entries.length ?? 0) > 0 || (exceptions.data?.exceptions.length ?? 0) > 0;
  return (
    <PulledScreen queries={[people, exceptions]}>
      <Muted>{t("pages.access.lead")}</Muted>
      <QueryPart query={people}>
        {(data) => (
          <>
            {data.entries.length === 0 ? <Banner tone="off" text={t("pages.access.open")} /> : null}
            {may("addPassword", target.project) ? (
              <Button
                label={t("pages.access.add")}
                onPress={() => setOpen({ kind: "person", entry: null })}
              />
            ) : null}
            {data.entries.length === 0 ? null : (
              <Section footer={t("pages.access.showNote")}>
                <Rows items={data.entries} keyOf={(entry) => entry.id}>
                  {(entry) => (
                    <Row title={entry.username} onPress={() => openPerson(entry)} chevron={false} />
                  )}
                </Rows>
              </Section>
            )}
          </>
        )}
      </QueryPart>
      {locked ? (
        <>
          <Section title={t("pages.access.exceptions")} footer={t("pages.access.exceptionText")}>
            <QueryPart query={exceptions}>
              {(data) => (
                <Rows
                  items={data.exceptions}
                  keyOf={(exception) => exception.id}
                  empty={t("pages.access.exceptionsNone")}
                >
                  {(exception) => (
                    <Row
                      title={said(exception)}
                      subtitle={t(`pages.access.kinds.${exception.kind}`)}
                      onPress={
                        may("removePasswordException", target.project)
                          ? () => openException(exception)
                          : undefined
                      }
                      chevron={false}
                    />
                  )}
                </Rows>
              )}
            </QueryPart>
          </Section>
          {may("addPasswordException", target.project) ? (
            <Button
              label={t("pages.access.exceptionAdd")}
              variant="secondary"
              onPress={() => setOpen({ kind: "exception" })}
            />
          ) : null}
        </>
      ) : null}
      {open?.kind === "person" ? (
        <Person target={target} entry={open.entry} refresh={refresh} onClose={() => setOpen(null)} />
      ) : null}
      {open?.kind === "exception" ? (
        <AddException target={target} refresh={refresh} onClose={() => setOpen(null)} />
      ) : null}
    </PulledScreen>
  );
}

function Person({
  target,
  entry,
  refresh,
  onClose,
}: {
  target: ServiceRef;
  entry: BasicAuthEntry | null;
  refresh: readonly (readonly string[])[];
  onClose: () => void;
}) {
  const { t } = useI18n();
  const [username, setUsername] = useState(entry?.username ?? "");
  const [password, setPassword] = useState("");
  const wrongName = /[\s:]/.test(username.trim());
  const save = useCall(
    (api) =>
      entry === null
        ? api.pages.passwords.add(target, { username: username.trim(), password })
        : api.pages.passwords.change(target, entry.id, {
            username: username.trim(),
            ...(password === "" ? {} : { password }),
          }),
    { refresh, done: t("pages.now"), onDone: onClose },
  );
  return (
    <Sheet
      title={
        entry === null ? t("pages.access.add") : t("pages.access.changeTitle", { username: entry.username })
      }
      onClose={onClose}
      footer={
        <Button
          label={t("common.save")}
          loading={save.isPending}
          disabled={username.trim() === "" || wrongName || (entry === null && password.trim() === "")}
          onPress={() => save.mutate(undefined)}
        />
      }
    >
      <TextField
        label={t("pages.access.username")}
        error={wrongName ? t("pages.access.usernameInvalid") : null}
        value={username}
        onChangeText={setUsername}
        autoFocus={entry === null}
      />
      <TextField
        label={t("pages.access.password")}
        hint={entry === null ? undefined : t("pages.access.passwordKeep")}
        value={password}
        onChangeText={setPassword}
        // It is meant to be given to visitors: whoever types it reads it.
        textContentType="none"
        autoComplete="off"
        mono
      />
    </Sheet>
  );
}

const KINDS: readonly BasicAuthExceptionKind[] = ["path", "ip", "method", "domain"];

function AddException({
  target,
  refresh,
  onClose,
}: {
  target: ServiceRef;
  refresh: readonly (readonly string[])[];
  onClose: () => void;
}) {
  const { t } = useI18n();
  const [kind, setKind] = useState<BasicAuthExceptionKind>("path");
  const [value, setValue] = useState("");
  const [method, setMethod] = useState<(typeof exemptMethods)[number]>("POST");
  const [domain, setDomain] = useState<string | null>(null);
  const domains = useServerQuery(serviceKey("domains", target), (api) => api.domains(target));
  const add = useCall(
    (api, request: CreateBasicAuthExceptionRequest) => api.pages.passwords.addException(target, request),
    { refresh, done: t("pages.now"), onDone: onClose },
  );
  const wanted = {
    path: { kind, value: value.trim() },
    ip: { kind, value: value.trim() },
    method: { kind, value: method, path: value.trim() },
    domain: { kind, value: domain ?? "" },
  }[kind];
  const checked = createBasicAuthExceptionRequest.safeParse(wanted);
  return (
    <Sheet
      title={t("pages.access.exceptionAdd")}
      onClose={onClose}
      footer={
        <Button
          label={t("common.add")}
          loading={add.isPending}
          disabled={!checked.success}
          onPress={() => checked.success && add.mutate(checked.data)}
        />
      }
    >
      <Section title={t("pages.access.kind")}>
        <ChoiceRows
          options={KINDS.map((one) => ({
            value: one,
            label: t(`pages.access.kinds.${one}`),
            detail: t(`pages.access.kindHints.${one}`),
          }))}
          value={kind}
          onChange={setKind}
        />
      </Section>
      {kind === "method" ? (
        <Chips
          options={exemptMethods.map((one) => ({ value: one, label: one }))}
          value={method}
          onChange={setMethod}
        />
      ) : null}
      {kind === "domain" ? (
        <Section title={t("pages.access.values.domain")}>
          <ChoiceRows
            options={(domains.data?.domains ?? []).map((one) => ({ value: one.id, label: one.url }))}
            value={domain}
            onChange={setDomain}
          />
        </Section>
      ) : (
        <TextField
          label={t(kind === "method" ? "pages.access.onPath" : `pages.access.values.${kind}`)}
          value={value}
          onChangeText={setValue}
          placeholder={kind === "ip" ? "203.0.113.0/24" : "/webform/*"}
          keyboardType={kind === "ip" ? "numbers-and-punctuation" : "url"}
          mono
        />
      )}
    </Sheet>
  );
}
