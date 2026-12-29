const { withAndroidManifest } = require("expo/config-plugins");

const CAMERA_FEATURES = ["android.hardware.camera", "android.hardware.camera.autofocus"];

/**
 * An app that may use the camera is taken by Google Play for one that can't do without, and hidden from
 * every device that has none. Here a camera is only one more way to join a picture.
 */
module.exports = (config) =>
  withAndroidManifest(config, (mod) => {
    const { manifest } = mod.modResults;
    const others = (manifest["uses-feature"] ?? []).filter(
      (feature) => !CAMERA_FEATURES.includes(feature.$["android:name"]),
    );
    manifest["uses-feature"] = [
      ...others,
      ...CAMERA_FEATURES.map((name) => ({ $: { "android:name": name, "android:required": "false" } })),
    ];
    return mod;
  });
