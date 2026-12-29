import { describe, expect, it } from "vitest";
import app from "../../app.json";
import en from "../../locales/en.json";
import fr from "../../locales/fr.json";

/**
 * What iOS asks an app to say before it reaches for the photos, the camera or the microphone. A page
 * shown in the Studio's preview can reach for each of them (a file field, a picture pressed for long),
 * and iOS closes an app that has no text for it.
 */
const NEEDED = [
  "NSPhotoLibraryUsageDescription",
  "NSPhotoLibraryAddUsageDescription",
  "NSCameraUsageDescription",
  "NSMicrophoneUsageDescription",
  "NSFaceIDUsageDescription",
] as const;

const picker = app.expo.plugins.find((plugin) => plugin[0] === "expo-image-picker")?.[1] as Record<
  string,
  string
>;
const faceId = app.expo.plugins.find((plugin) => plugin[0] === "expo-local-authentication")?.[1] as Record<
  string,
  string
>;

describe("the texts iOS shows before the photos, the camera and the microphone", () => {
  it("are there in both languages", () => {
    for (const key of NEEDED) {
      expect(en.ios[key], `${key} in English`).toMatch(/^Opsifier /);
      expect(fr.ios[key], `${key} in French`).toMatch(/^Opsifier /);
    }
    expect(Object.keys(fr.ios).sort()).toEqual(Object.keys(en.ios).sort());
  });

  it("are the same in the app itself, whose texts serve every other language", () => {
    expect(picker.photosPermission).toBe(en.ios.NSPhotoLibraryUsageDescription);
    expect(picker.cameraPermission).toBe(en.ios.NSCameraUsageDescription);
    expect(picker.microphonePermission).toBe(en.ios.NSMicrophoneUsageDescription);
    expect(faceId.faceIDPermission).toBe(en.ios.NSFaceIDUsageDescription);
    expect(app.expo.ios.infoPlist.NSPhotoLibraryAddUsageDescription).toBe(
      en.ios.NSPhotoLibraryAddUsageDescription,
    );
  });

  it("leave the microphone out on Android, where the preview does without", () => {
    expect(app.expo.android.blockedPermissions).toContain("android.permission.RECORD_AUDIO");
  });

  it("leave the app to devices without a camera, which Google Play would hide it from", () => {
    expect(app.expo.plugins).toContain("./plugins/optional-camera");
  });
});
