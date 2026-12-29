import type { ServiceRef } from "@opsifier/client";
import { useState } from "react";
import { StyleSheet, View } from "react-native";
import { useI18n } from "../../i18n/I18nProvider";
import { useCall, useMay } from "../../state/use-server-query";
import { Button, Row, Section, Separator } from "../../ui/components";
import { TextField } from "../../ui/kit/fields";
import { MarkdownView } from "../../ui/kit/MarkdownView";
import { Sheet } from "../../ui/kit/sheet";
import { space } from "../../ui/theme";
import { serviceKey } from "./keys";

/**
 * What the team wrote about a service, in the three states that must not be confused: none yet, put
 * away, and shown. Taking what was put away for nothing would have someone write over it.
 */
export function Notes({ target, notes, hidden }: { target: ServiceRef; notes: string; hidden: boolean }) {
  const { t } = useI18n();
  const maySave = useMay()("saveNotes", target.project);
  const [editing, setEditing] = useState(false);
  const [unfolded, setUnfolded] = useState(false);
  const written = notes.trim();
  if (written === "" && !maySave) {
    return null;
  }
  return (
    <Section title={t("pages.notes.title")}>
      {written === "" ? (
        <Row title={t("pages.notes.empty")} onPress={() => setEditing(true)} />
      ) : hidden && !unfolded ? (
        <Row
          title={t("pages.notes.show")}
          subtitle={t("pages.notes.hidden")}
          onPress={() => setUnfolded(true)}
        />
      ) : (
        <>
          <View style={styles.written}>
            <MarkdownView text={written} />
          </View>
          {maySave ? (
            <>
              <Separator />
              <Row title={t("pages.notes.edit")} onPress={() => setEditing(true)} />
            </>
          ) : null}
        </>
      )}
      {editing ? <EditNotes target={target} saved={notes} onClose={() => setEditing(false)} /> : null}
    </Section>
  );
}

function EditNotes({ target, saved, onClose }: { target: ServiceRef; saved: string; onClose: () => void }) {
  const { t } = useI18n();
  const [text, setText] = useState(saved);
  const save = useCall((api) => api.pages.saveNotes(target, text), {
    refresh: [serviceKey("service", target)],
    done: t("common.saved"),
    onDone: onClose,
  });
  return (
    <Sheet
      title={t("pages.notes.edit")}
      onClose={onClose}
      footer={
        <Button
          label={t("common.save")}
          loading={save.isPending}
          disabled={text === saved}
          onPress={() => save.mutate(undefined)}
        />
      }
    >
      <TextField
        label={t("pages.notes.title")}
        hint={t("pages.notes.hint")}
        value={text}
        onChangeText={setText}
        placeholder={t("pages.notes.placeholder")}
        multiline
        tall
        autoFocus
        autoCapitalize="sentences"
        autoCorrect
      />
    </Sheet>
  );
}

const styles = StyleSheet.create({
  written: { padding: space.lg },
});
