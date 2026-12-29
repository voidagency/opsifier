import type { StudioRemark } from "@opsifier/contract";
import { MAX_STUDIO_ATTACHMENT_BYTES } from "@opsifier/contract";
import {
  elementLabel,
  isAttachableName,
  MAX_MESSAGE_FILES,
  MAX_MESSAGE_IMAGES,
  type SelectedElement,
  type TextEdit,
} from "@opsifier/contract/studio-conversation";
import { type ComponentRef, useEffect, useRef, useState } from "react";
import { ActivityIndicator, Linking, Pressable, ScrollView, StyleSheet, TextInput, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { useT } from "../../i18n/I18nProvider";
import { forgetCopies } from "../../state/copies";
import { Button, Muted } from "../../ui/components";
import { useKeyboardShown } from "../../ui/kit/AboveKeyboard";
import { IconButton } from "../../ui/kit/controls";
import { confirm, showMenu } from "../../ui/kit/menu";
import { Pictures } from "../../ui/kit/Pictures";
import { showToast } from "../../ui/kit/toast";
import { radius, space, usePalette } from "../../ui/theme";
import {
  canTakePictures,
  chooseFiles,
  choosePictures,
  imageToDataUrl,
  type PhoneFile,
  takePicture,
} from "./attachments";
import { ElementTag, FileTag, RemarkQuote, TextEditTag, tagOfRemark } from "./chips";
import type { MessageDraft } from "./use-workspace";

/** Why a message waits, and the button that ends the wait. */
export interface ComposerLock {
  text: string;
  action: string;
  onAction: () => void;
  busy: boolean;
}

/** Where someone writes to the agent, with what goes along: pictures, files, and what they chose in the preview. */
export function Composer({
  fresh,
  sending,
  busy,
  stopping,
  element,
  onClearElement,
  edits,
  onRemoveEdit,
  remark,
  screenshot,
  onClearRemark,
  lock,
  onSend,
  onStop,
}: {
  fresh: boolean;
  sending: boolean;
  busy: boolean;
  stopping: boolean;
  element: SelectedElement | null;
  onClearElement: () => void;
  edits: readonly TextEdit[];
  onRemoveEdit: (index: number) => void;
  /** The remark the next message hands to the agent. */
  remark: StudioRemark | null;
  /** Its screenshot, once read. */
  screenshot: string | null;
  onClearRemark: () => void;
  lock: ComposerLock | null;
  /** Resolves true once sent, when what was typed can go. */
  onSend: (draft: MessageDraft) => Promise<boolean>;
  onStop: () => void;
}) {
  const t = useT();
  const palette = usePalette();
  const insets = useSafeAreaInsets();
  const keyboard = useKeyboardShown();
  const [text, setText] = useState("");
  const [images, setImages] = useState<string[]>([]);
  const [files, setFiles] = useState<PhoneFile[]>([]);
  const [reading, setReading] = useState(false);
  const field = useRef<ComponentRef<typeof TextInput>>(null);

  // Pointing at an element, or handing a remark over, is the start of a request about it.
  useEffect(() => {
    if (element !== null || remark !== null) {
      field.current?.focus();
    }
  }, [element, remark]);

  // A remark handed over brings its screenshot, once, as one of the images: seen, and removable. It goes
  // with the remark: left out, or another handed over, it leaves the images too.
  const joined = useRef<{ id: string; url: string } | null>(null);
  useEffect(() => {
    const before = joined.current;
    if (before !== null && before.id !== remark?.id) {
      joined.current = null;
      setImages((current) => current.filter((url) => url !== before.url));
    }
    if (remark === null || screenshot === null || joined.current !== null) {
      return;
    }
    joined.current = { id: remark.id, url: screenshot };
    setImages((current) =>
      current.includes(screenshot) || current.length >= MAX_MESSAGE_IMAGES
        ? current
        : [...current, screenshot],
    );
  }, [remark, screenshot]);

  const addPictures = async (uris: readonly string[]) => {
    const room = MAX_MESSAGE_IMAGES - images.length;
    if (uris.length > room) {
      showToast(t("studio.composer.tooManyImages", { count: MAX_MESSAGE_IMAGES }), "bad");
    }
    setReading(true);
    for (const uri of uris.slice(0, Math.max(0, room))) {
      try {
        const url = await imageToDataUrl(uri);
        setImages((current) => (current.length < MAX_MESSAGE_IMAGES ? [...current, url] : current));
      } catch {
        showToast(t("studio.composer.imageFailed"), "bad");
      }
    }
    forgetCopies(uris);
    setReading(false);
  };

  const addFiles = (chosen: readonly PhoneFile[]) => {
    const good: PhoneFile[] = [];
    for (const file of chosen) {
      if (!isAttachableName(file.name)) {
        showToast(t("studio.composer.fileType", { name: file.name }), "bad");
      } else if (file.size > MAX_STUDIO_ATTACHMENT_BYTES) {
        showToast(t("studio.composer.fileTooLarge", { name: file.name }), "bad");
      } else if (file.size === 0) {
        showToast(t("studio.composer.fileEmpty", { name: file.name }), "bad");
      } else {
        good.push(file);
      }
    }
    if (files.length + good.length > MAX_MESSAGE_FILES) {
      showToast(t("studio.composer.tooManyFiles", { count: MAX_MESSAGE_FILES }), "bad");
    }
    const taken = good.slice(0, Math.max(0, MAX_MESSAGE_FILES - files.length));
    forgetCopies(chosen.filter((file) => !taken.includes(file)).map((file) => file.uri));
    setFiles((current) => [...current, ...taken]);
  };

  /** How many more pictures the message takes. Says so when it takes none. */
  const roomForPictures = () => {
    const room = MAX_MESSAGE_IMAGES - images.length;
    if (room <= 0) {
      showToast(t("studio.composer.tooManyImages", { count: MAX_MESSAGE_IMAGES }), "bad");
    }
    return Math.max(0, room);
  };

  const photograph = async () => {
    const { uris, refusedBefore } = await takePicture();
    if (!refusedBefore) {
      await addPictures(uris);
      return;
    }
    const open = await confirm(t, {
      title: t("studio.composer.cameraRefused"),
      body: t("studio.composer.cameraRefusedText"),
      action: t("studio.composer.openSettings"),
    });
    if (open) {
      await Linking.openSettings();
    }
  };

  const attach = () =>
    showMenu(t, [
      {
        label: t("studio.composer.photo"),
        icon: "images-outline",
        onPress: () => {
          const room = roomForPictures();
          if (room > 0) {
            choosePictures(room)
              .then(addPictures)
              .catch(() => showToast(t("studio.composer.imageFailed"), "bad"));
          }
        },
      },
      canTakePictures()
        ? {
            label: t("studio.composer.camera"),
            icon: "camera-outline",
            onPress: () => {
              if (roomForPictures() > 0) {
                photograph().catch(() => showToast(t("studio.composer.cameraFailed"), "bad"));
              }
            },
          }
        : null,
      {
        label: t("studio.composer.file"),
        icon: "document-outline",
        onPress: () => {
          chooseFiles()
            .then(async (chosen) => {
              addFiles(chosen.filter((file) => !file.picture));
              const pictures = chosen.filter((file) => file.picture);
              if (pictures.length > 0) {
                await addPictures(pictures.map((file) => file.uri));
              }
            })
            .catch(() => showToast(t("common.unknownError"), "bad"));
        },
      },
    ]);

  // A remark handed over is a message on its own: the person may add to it, or send it as it is.
  const empty =
    text.trim() === "" && images.length === 0 && files.length === 0 && remark === null && edits.length === 0;

  const submit = async () => {
    if (empty || lock !== null || sending || reading) {
      return;
    }
    // What is added while the message and its files go stays for the next one.
    const sent = { text, images, files };
    const done = await onSend({ ...sent, element, edits, remark, screenshot: joined.current?.url ?? null });
    if (done) {
      forgetCopies(sent.files.map((file) => file.uri));
      setText((current) =>
        current.startsWith(sent.text) ? current.slice(sent.text.length).trimStart() : current,
      );
      setImages((current) => current.filter((url) => !sent.images.includes(url)));
      setFiles((current) => current.filter((file) => !sent.files.includes(file)));
    }
  };

  const bottom = keyboard ? space.sm : Math.max(insets.bottom, space.md);
  if (lock !== null) {
    return (
      <View style={[styles.locked, { borderTopColor: palette.rule, paddingBottom: bottom }]}>
        <Muted>{lock.text}</Muted>
        <Button label={lock.action} variant="secondary" loading={lock.busy} onPress={lock.onAction} />
      </View>
    );
  }

  const placeholder =
    remark !== null
      ? "studio.composer.remark"
      : edits.length > 0
        ? "studio.composer.edits"
        : element !== null
          ? "studio.composer.element"
          : fresh
            ? "studio.composer.first"
            : "studio.composer.next";
  const carries =
    remark !== null || element !== null || edits.length > 0 || images.length > 0 || files.length > 0;

  return (
    <View style={[styles.composer, { borderTopColor: palette.rule, paddingBottom: bottom }]}>
      {carries ? (
        <ScrollView
          style={styles.carried}
          contentContainerStyle={styles.carriedBody}
          keyboardShouldPersistTaps="handled"
        >
          {remark === null ? null : <RemarkQuote tag={tagOfRemark(remark)} onRemove={onClearRemark} />}
          {remark?.element === undefined || remark.element === null ? null : (
            <ElementTag label={elementLabel(remark.element)} />
          )}
          {element === null ? null : <ElementTag label={elementLabel(element)} onRemove={onClearElement} />}
          {edits.map((edit, index) => (
            <TextEditTag
              key={`${edit.element.path} ${edit.element.selector}`}
              before={edit.before}
              after={edit.after}
              onRemove={() => onRemoveEdit(index)}
            />
          ))}
          {files.map((file, index) => (
            <FileTag
              key={file.uri}
              name={file.name}
              onRemove={() => {
                // One that is being sent is still to be read.
                if (!sending) {
                  forgetCopies([file.uri]);
                }
                setFiles((current) => current.filter((_, at) => at !== index));
              }}
            />
          ))}
          <Pictures
            urls={images}
            label={t("studio.composer.image")}
            onRemove={(index) => setImages((current) => current.filter((_, at) => at !== index))}
            removeLabel={(number) => t("studio.composer.removeImage", { number })}
          />
        </ScrollView>
      ) : null}
      <View style={styles.line}>
        <IconButton
          icon="add-circle-outline"
          size={26}
          label={t("studio.composer.attach")}
          onPress={attach}
        />
        <TextInput
          ref={field}
          value={text}
          onChangeText={setText}
          multiline
          placeholder={t(placeholder)}
          placeholderTextColor={palette.off}
          accessibilityLabel={t("studio.composer.label")}
          style={[
            styles.field,
            { color: palette.ink, backgroundColor: palette.raised, borderColor: palette.rule },
          ]}
        />
        {busy && empty ? (
          <Pressable
            onPress={onStop}
            disabled={stopping}
            accessibilityRole="button"
            accessibilityLabel={t("studio.conversation.stop")}
            style={[styles.send, { backgroundColor: palette.ink, opacity: stopping ? 0.5 : 1 }]}
          >
            <View style={[styles.stop, { backgroundColor: palette.bg }]} />
          </Pressable>
        ) : (
          <View style={[styles.send, { opacity: empty || sending || reading ? 0.45 : 1 }]}>
            {sending || reading ? (
              <ActivityIndicator color={palette.accent} />
            ) : (
              <IconButton
                icon="arrow-up"
                label={t("studio.composer.send")}
                filled
                disabled={empty}
                onPress={() => {
                  submit().catch(() => undefined);
                }}
              />
            )}
          </View>
        )}
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  composer: { borderTopWidth: StyleSheet.hairlineWidth, paddingTop: space.sm, gap: space.sm },
  locked: { borderTopWidth: StyleSheet.hairlineWidth, padding: space.lg, gap: space.md },
  carried: { maxHeight: 190 },
  carriedBody: { gap: space.sm, paddingHorizontal: space.lg, paddingTop: space.sm, alignItems: "flex-start" },
  line: { flexDirection: "row", alignItems: "flex-end", gap: space.xs, paddingHorizontal: space.sm },
  field: {
    flex: 1,
    minHeight: 40,
    maxHeight: 140,
    borderWidth: 1,
    borderRadius: radius + 6,
    paddingHorizontal: space.md + 2,
    paddingTop: 9,
    paddingBottom: 9,
    fontSize: 16,
    lineHeight: 21,
  },
  send: { width: 38, height: 40, borderRadius: 10, alignItems: "center", justifyContent: "center" },
  stop: { width: 13, height: 13, borderRadius: 3 },
});
