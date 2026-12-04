import * as LocalAuthentication from "expo-local-authentication";
import { Platform } from "react-native";

export type LockMethod = "faceId" | "touchId" | "biometrics";

/** Which way the phone unlocks the app, or null when it has no biometrics set up. */
export async function availableLockMethod(): Promise<LockMethod | null> {
  try {
    if (!(await LocalAuthentication.hasHardwareAsync()) || !(await LocalAuthentication.isEnrolledAsync())) {
      return null;
    }
    const types = await LocalAuthentication.supportedAuthenticationTypesAsync();
    if (Platform.OS === "ios") {
      if (types.includes(LocalAuthentication.AuthenticationType.FACIAL_RECOGNITION)) {
        return "faceId";
      }
      if (types.includes(LocalAuthentication.AuthenticationType.FINGERPRINT)) {
        return "touchId";
      }
    }
    return "biometrics";
  } catch {
    return null;
  }
}

/** Asks the phone to recognise its owner, with the passcode as a fallback. */
export async function authenticate(promptMessage: string, cancelLabel: string): Promise<boolean> {
  try {
    const result = await LocalAuthentication.authenticateAsync({
      promptMessage,
      cancelLabel,
      disableDeviceFallback: false,
    });
    return result.success;
  } catch {
    return false;
  }
}
