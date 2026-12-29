import type { StudioRemark } from "@opsifier/contract";
import { deviceOfWidth, type RemarkTag } from "@opsifier/contract/studio-conversation";
import { StyleSheet, Text, View } from "react-native";
import { useT } from "../../i18n/I18nProvider";
import { Chip } from "../../ui/kit/controls";
import { space, usePalette } from "../../ui/theme";

/** What a message carries besides its words, each as a small tag, removable while it is being written. */

export function ElementTag({ label, onRemove }: { label: string; onRemove?: () => void }) {
  const t = useT();
  return (
    <Chip
      icon="locate-outline"
      label={label}
      onRemove={onRemove}
      removeLabel={t("studio.composer.remove", { name: label })}
    />
  );
}

export function FileTag({ name, onRemove }: { name: string; onRemove?: () => void }) {
  const t = useT();
  return (
    <Chip
      icon="document-outline"
      label={name}
      onRemove={onRemove}
      removeLabel={t("studio.composer.remove", { name })}
    />
  );
}

export function TextEditTag({
  before,
  after,
  onRemove,
}: {
  before: string;
  after: string;
  onRemove?: () => void;
}) {
  const t = useT();
  return (
    <Chip
      icon="create-outline"
      label={before === "" ? after : `${before} → ${after}`}
      onRemove={onRemove}
      removeLabel={t("studio.composer.remove", { name: t("studio.composer.textEdit") })}
    />
  );
}

export function RestoreTag({ subject }: { subject: string }) {
  const t = useT();
  return (
    <Chip
      icon="refresh-outline"
      label={t("studio.composer.version", { subject: subject || t("studio.versions.untitled") })}
    />
  );
}

export const tagOfRemark = (remark: StudioRemark): RemarkTag => ({
  number: remark.number,
  path: remark.path,
  device: remark.viewport === null ? null : deviceOfWidth(remark.viewport.width),
  text: remark.text,
});

/** A remark handed to the agent: its number, its page, and what it says. */
export function RemarkQuote({ tag, onRemove }: { tag: RemarkTag; onRemove?: () => void }) {
  const t = useT();
  const palette = usePalette();
  const name = t("studio.remarks.name", { number: tag.number });
  return (
    <View style={styles.quote}>
      <Chip
        icon="chatbox-ellipses-outline"
        label={`${name} · ${tag.path}`}
        onRemove={onRemove}
        removeLabel={t("studio.composer.remove", { name })}
      />
      {tag.text === "" ? null : (
        <Text
          style={[styles.words, { color: palette.muted, borderLeftColor: palette.busy }]}
          numberOfLines={4}
        >
          {tag.text}
        </Text>
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  quote: { gap: 6, alignItems: "flex-start" },
  words: { fontSize: 13, lineHeight: 18, borderLeftWidth: 2, paddingLeft: space.sm },
});
