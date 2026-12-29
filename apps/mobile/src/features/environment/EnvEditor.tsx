import type { PanelApi } from "@opsifier/client";
import { type EnvDocument, type EnvSummary, firstInvalidEnvLine, parseEnvText } from "@opsifier/contract";
import { useState } from "react";
import { StyleSheet, View } from "react-native";
import { useI18n } from "../../i18n/I18nProvider";
import { isEnvName, isEnvValue, removeEnv, setEnv } from "../../lib/env-text";
import { useCall, useServerQuery } from "../../state/use-server-query";
import { Button, EmptyRow, Muted, Row, Section } from "../../ui/components";
import { copySecret } from "../../ui/kit/controls";
import { TextField } from "../../ui/kit/fields";
import { confirm, showMenu } from "../../ui/kit/menu";
import { QueryPart } from "../../ui/kit/QueryPart";
import { PulledScreen } from "../../ui/kit/QueryScreen";
import { Rows } from "../../ui/kit/Rows";
import { Sheet } from "../../ui/kit/sheet";
import { showToast } from "../../ui/kit/toast";
import { monoFont, space } from "../../ui/theme";

type Editing = { kind: "one"; name: string | null } | { kind: "text" } | null;

/** A value as long as a certificate would fill the screen: its row shows how it starts. */
const VALUE_SHOWN = 160;
const shownValue = (value: string): string =>
  value === "" ? "—" : value.length > VALUE_SHOWN ? `${value.slice(0, VALUE_SHOWN)}…` : value;

/** The whole text was edited while someone else saved another. */
class ChangedMeanwhile extends Error {}

/**
 * The variables of a service or a project. Only their names show at first: reading the values is a call of
 * its own, which the panel writes down. A change is made to the variables as they are at that moment, so
 * that what someone else saved meanwhile is kept.
 */
export function EnvEditor({
  lead,
  queryKey,
  names,
  reveal,
  save,
  mayReveal,
  maySave,
}: {
  lead: string;
  queryKey: readonly string[];
  names: (api: PanelApi) => Promise<EnvSummary>;
  reveal: (api: PanelApi) => Promise<EnvDocument>;
  save: (api: PanelApi, env: string) => Promise<EnvSummary>;
  mayReveal: boolean;
  maySave: boolean;
}) {
  const { t } = useI18n();
  const summary = useServerQuery(queryKey, names);
  const [env, setEnvText] = useState<string | null>(null);
  const [editing, setEditing] = useState<Editing>(null);
  const show = useCall(reveal, { onDone: (document) => setEnvText(document.env) });
  const change = useCall(
    async (api, edit: (text: string) => string) => {
      const next = edit((await reveal(api)).env);
      await save(api, next);
      return next;
    },
    {
      refresh: [queryKey],
      done: t("pages.nextDeployment"),
      onDone: (next) => {
        setEnvText(next);
        setEditing(null);
      },
      onError: (error) => {
        if (!(error instanceof ChangedMeanwhile)) {
          return false;
        }
        showToast(t("pages.environment.changedMeanwhile"), "bad");
        return true;
      },
    },
  );
  const pairs = env === null ? null : parseEnvText(env);
  const remove = async (name: string) => {
    const sure = await confirm(t, {
      title: t("pages.environment.removeTitle", { name }),
      body: t("pages.environment.removeText"),
      action: t("common.delete"),
      destructive: true,
    });
    if (sure) {
      change.mutate((text) => removeEnv(text, name));
    }
  };
  const open = (pair: { key: string; value: string }) =>
    showMenu(
      t,
      [
        {
          label: t("pages.environment.copyValue"),
          icon: "copy-outline",
          onPress: () => copySecret(pair.value, t("common.copied")),
        },
        maySave
          ? {
              label: t("common.edit"),
              icon: "create-outline",
              onPress: () => setEditing({ kind: "one", name: pair.key }),
            }
          : null,
        maySave
          ? {
              label: t("common.delete"),
              icon: "trash-outline",
              destructive: true,
              onPress: () => remove(pair.key),
            }
          : null,
      ],
      pair.key,
    );
  return (
    <PulledScreen queries={[summary]}>
      <Muted>{lead}</Muted>
      {pairs === null && mayReveal ? (
        <View style={styles.reveal}>
          <Button
            label={t("pages.environment.reveal")}
            onPress={() => show.mutate(undefined)}
            loading={show.isPending}
          />
          <Muted>{t("pages.environment.revealNote")}</Muted>
        </View>
      ) : null}
      {pairs !== null && maySave ? (
        <View style={styles.buttons}>
          <View style={styles.fill}>
            <Button
              label={t("common.add")}
              onPress={() => setEditing({ kind: "one", name: null })}
              disabled={change.isPending}
            />
          </View>
          <View style={styles.fill}>
            <Button
              label={t("pages.environment.asText")}
              variant="secondary"
              onPress={() => setEditing({ kind: "text" })}
              disabled={change.isPending}
            />
          </View>
        </View>
      ) : null}
      <QueryPart query={summary}>
        {(data) => (
          <Section title={t("pages.environment.count", { count: pairs?.length ?? data.names.length })}>
            {pairs === null ? (
              <Rows items={data.names} keyOf={(name) => name} empty={t("pages.environment.empty")}>
                {(name) => <Row title={name} />}
              </Rows>
            ) : pairs.length === 0 ? (
              <EmptyRow text={t("pages.environment.empty")} />
            ) : (
              <Rows
                items={pairs.map((pair, index) => ({ ...pair, index }))}
                keyOf={(pair) => String(pair.index)}
              >
                {(pair) => (
                  <Row
                    title={pair.key}
                    subtitle={shownValue(pair.value)}
                    subtitleStyle={styles.value}
                    onPress={() => open(pair)}
                    chevron={false}
                  />
                )}
              </Rows>
            )}
          </Section>
        )}
      </QueryPart>
      {editing?.kind === "one" && pairs !== null ? (
        <OneVariable
          name={editing.name}
          value={pairs.findLast((pair) => pair.key === editing.name)?.value ?? ""}
          taken={pairs.map((pair) => pair.key)}
          busy={change.isPending}
          onSave={(name, value) => change.mutate((text) => setEnv(text, name, value))}
          onClose={() => setEditing(null)}
        />
      ) : null}
      {editing?.kind === "text" && env !== null ? (
        <AsText
          text={env}
          busy={change.isPending}
          onSave={(next) =>
            change.mutate((present) => {
              if (present !== env) {
                throw new ChangedMeanwhile();
              }
              return next;
            })
          }
          onClose={() => setEditing(null)}
        />
      ) : null}
    </PulledScreen>
  );
}

function OneVariable({
  name,
  value,
  taken,
  busy,
  onSave,
  onClose,
}: {
  name: string | null;
  value: string;
  taken: readonly string[];
  busy: boolean;
  onSave: (name: string, value: string) => void;
  onClose: () => void;
}) {
  const { t } = useI18n();
  const [typedName, setTypedName] = useState(name ?? "");
  const [typed, setTyped] = useState(value);
  const wanted = typedName.trim();
  const wrongName =
    wanted === ""
      ? null
      : !isEnvName(wanted)
        ? t("pages.environment.nameInvalid")
        : name === null && taken.includes(wanted)
          ? t("pages.environment.nameTaken")
          : null;
  const wrongValue = isEnvValue(typed) ? null : t("pages.environment.valueInvalid");
  return (
    <Sheet
      title={name === null ? t("pages.environment.add") : t("pages.environment.editTitle", { name })}
      onClose={onClose}
      footer={
        <Button
          label={t("common.save")}
          loading={busy}
          disabled={wanted === "" || wrongName !== null || wrongValue !== null}
          onPress={() => onSave(wanted, typed)}
        />
      }
    >
      {name === null ? (
        <TextField
          label={t("pages.environment.name")}
          value={typedName}
          onChangeText={setTypedName}
          error={wrongName}
          autoCapitalize="characters"
          mono
          autoFocus
        />
      ) : null}
      <TextField
        label={t("pages.environment.value")}
        value={typed}
        onChangeText={setTyped}
        error={wrongValue}
        mono
        multiline
        autoFocus={name !== null}
      />
    </Sheet>
  );
}

function AsText({
  text,
  busy,
  onSave,
  onClose,
}: {
  text: string;
  busy: boolean;
  onSave: (text: string) => void;
  onClose: () => void;
}) {
  const { t } = useI18n();
  const [typed, setTyped] = useState(text);
  const line = firstInvalidEnvLine(typed);
  return (
    <Sheet
      title={t("pages.environment.asText")}
      onClose={onClose}
      footer={
        <Button
          label={t("common.save")}
          loading={busy}
          disabled={line !== null || typed === text}
          onPress={() => onSave(typed)}
        />
      }
    >
      <TextField
        label={t("pages.list.environment")}
        hint={t("pages.environment.asTextHint")}
        error={line === null ? null : t("pages.environment.lineInvalid", { line })}
        value={typed}
        onChangeText={setTyped}
        multiline
        tall
        mono
        autoFocus
      />
    </Sheet>
  );
}

const styles = StyleSheet.create({
  reveal: { gap: space.sm },
  buttons: { flexDirection: "row", gap: space.md },
  fill: { flex: 1 },
  value: { fontFamily: monoFont, fontSize: 13 },
});
