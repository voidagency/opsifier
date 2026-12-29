import { STUDIO_ATTACHMENT_TYPES } from "@opsifier/contract";
import * as Device from "expo-device";
import * as DocumentPicker from "expo-document-picker";
import { File } from "expo-file-system";
import { ImageManipulator, SaveFormat } from "expo-image-manipulator";
import * as ImagePicker from "expo-image-picker";
import { Platform } from "react-native";
import { forgetReceivedFiles } from "../../state/copies";

/** The longest side of an image sent to the agent. The model reads a screenshot as well at this size. */
const MAX_SIDE = 1600;
/** Under the panel's request size limit with a few images and the text around them. */
const MAX_DATA_URL_CHARS = 240_000;

/** A file of the phone that goes with a message. */
export interface PhoneFile {
  uri: string;
  name: string;
  size: number;
}

/** Turns a picture of the phone into a JPEG small enough to send: scaled down, then lighter until it fits. */
export async function imageToDataUrl(uri: string): Promise<string> {
  const source = await ImageManipulator.manipulate(uri).renderAsync();
  let scale = Math.min(1, MAX_SIDE / Math.max(source.width, source.height));
  let quality = 0.85;
  for (let attempt = 0; attempt < 6; attempt += 1) {
    const context = ImageManipulator.manipulate(source);
    context.resize({
      width: Math.max(1, Math.round(source.width * scale)),
      height: Math.max(1, Math.round(source.height * scale)),
    });
    const image = await context.renderAsync();
    const saved = await image.saveAsync({ base64: true, compress: quality, format: SaveFormat.JPEG });
    // Only its text is needed: the copy leaves the phone's cache at once.
    new File(saved.uri).delete();
    const url = `data:image/jpeg;base64,${saved.base64 ?? ""}`;
    if (saved.base64 !== undefined && url.length <= MAX_DATA_URL_CHARS) {
      return url;
    }
    scale *= 0.8;
    quality = Math.max(0.6, quality - 0.08);
  }
  throw new Error("This image is too large to send.");
}

/** Pictures the person chooses in the phone's library: the system shows it, and gives those alone. */
export async function choosePictures(most: number): Promise<string[]> {
  const chosen = await ImagePicker.launchImageLibraryAsync({
    mediaTypes: ["images"],
    allowsMultipleSelection: most > 1,
    selectionLimit: most,
    orderedSelection: true,
    exif: false,
  });
  return chosen.canceled ? [] : chosen.assets.map((asset) => asset.uri);
}

/**
 * Before Android 10 a picture is taken only by an app that may write anywhere on the phone, which this one
 * never asks. iOS closes an app that opens a camera that is not there: a simulator has none, and a Mac that
 * runs this app may have none.
 */
export function canTakePictures(): boolean {
  return Platform.OS === "ios"
    ? Device.isDevice && Device.deviceType !== Device.DeviceType.DESKTOP
    : Number(Platform.Version) >= 29;
}

/** A picture taken now: a sketch on paper, a screen across the desk. The system asks for the camera once. */
export async function takePicture(): Promise<{ uris: string[]; refusedBefore: boolean }> {
  const before = await ImagePicker.getCameraPermissionsAsync();
  const now = before.granted ? before : await ImagePicker.requestCameraPermissionsAsync();
  if (!now.granted) {
    // Someone who has just said no knows it. A no from another day is only changed in the phone's settings.
    return { uris: [], refusedBefore: !before.canAskAgain };
  }
  const taken = await ImagePicker.launchCameraAsync({ mediaTypes: ["images"], exif: false });
  return { uris: taken.canceled ? [] : taken.assets.map((asset) => asset.uri), refusedBefore: false };
}

/** Files the person chooses in the phone's files, of the kinds a message can carry. */
export async function chooseFiles(): Promise<(PhoneFile & { picture: boolean })[]> {
  const chosen = await DocumentPicker.getDocumentAsync({
    multiple: true,
    copyToCacheDirectory: true,
    type: ["image/*", ...new Set(Object.values(STUDIO_ATTACHMENT_TYPES))],
  });
  if (chosen.canceled) {
    return [];
  }
  forgetReceivedFiles();
  return chosen.assets.map((asset) => ({
    uri: asset.uri,
    name: asset.name,
    size: asset.size ?? new File(asset.uri).size ?? 0,
    picture: asset.mimeType?.startsWith("image/") === true,
  }));
}

export const readBytes = (file: PhoneFile): Promise<Uint8Array> => new File(file.uri).bytes();
