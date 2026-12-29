import { beforeEach, describe, expect, it, vi } from "vitest";

const camera = {
  getCameraPermissionsAsync: vi.fn(),
  requestCameraPermissionsAsync: vi.fn(),
  launchCameraAsync: vi.fn(),
};
vi.mock("expo-image-picker", () => camera);
vi.mock("expo-document-picker", () => ({}));
vi.mock("expo-file-system", () => ({ File: class {} }));
vi.mock("expo-image-manipulator", () => ({ ImageManipulator: {}, SaveFormat: {} }));
vi.mock("react-native", () => ({ Platform: { OS: "ios", Version: "26.5" } }));

const { canTakePictures, takePicture } = await import("./attachments");

describe("a picture taken for the agent", () => {
  beforeEach(() => {
    for (const call of Object.values(camera)) {
      call.mockReset();
    }
  });

  it("asks for the camera the first time, then gives the picture", async () => {
    camera.getCameraPermissionsAsync.mockResolvedValue({ granted: false, canAskAgain: true });
    camera.requestCameraPermissionsAsync.mockResolvedValue({ granted: true });
    camera.launchCameraAsync.mockResolvedValue({ canceled: false, assets: [{ uri: "file:///now.jpg" }] });
    expect(canTakePictures).toBe(true);
    expect(await takePicture()).toEqual({ uris: ["file:///now.jpg"], refusedBefore: false });
    expect(camera.launchCameraAsync).toHaveBeenCalledWith({ mediaTypes: ["images"], exif: false });
  });

  it("says nothing to someone who has just refused, and sends to the settings after that", async () => {
    camera.requestCameraPermissionsAsync.mockResolvedValue({ granted: false, canAskAgain: false });
    camera.getCameraPermissionsAsync.mockResolvedValueOnce({ granted: false, canAskAgain: true });
    expect(await takePicture()).toEqual({ uris: [], refusedBefore: false });
    camera.getCameraPermissionsAsync.mockResolvedValueOnce({ granted: false, canAskAgain: false });
    expect(await takePicture()).toEqual({ uris: [], refusedBefore: true });
    expect(camera.launchCameraAsync).not.toHaveBeenCalled();
  });

  it("gives nothing when the camera is closed without a picture", async () => {
    camera.getCameraPermissionsAsync.mockResolvedValue({ granted: true });
    camera.launchCameraAsync.mockResolvedValue({ canceled: true, assets: null });
    expect(await takePicture()).toEqual({ uris: [], refusedBefore: false });
    expect(camera.requestCameraPermissionsAsync).not.toHaveBeenCalled();
  });
});
