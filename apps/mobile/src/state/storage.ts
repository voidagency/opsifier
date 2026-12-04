import AsyncStorage from "@react-native-async-storage/async-storage";
import * as SecureStore from "expo-secure-store";
import { createServerStore, type KeyValueStore, type SecretStore } from "../lib/servers";

/** Sessions open only while the phone is unlocked, and never leave it in a backup. */
const SECRET_OPTIONS: SecureStore.SecureStoreOptions = {
  keychainAccessible: SecureStore.WHEN_UNLOCKED_THIS_DEVICE_ONLY,
};

const plain: KeyValueStore = {
  getItem: (key) => AsyncStorage.getItem(key),
  setItem: (key, value) => AsyncStorage.setItem(key, value),
  removeItem: (key) => AsyncStorage.removeItem(key),
};

const secrets: SecretStore = {
  get: (key) => SecureStore.getItemAsync(key, SECRET_OPTIONS),
  set: (key, value) => SecureStore.setItemAsync(key, value, SECRET_OPTIONS),
  remove: (key) => SecureStore.deleteItemAsync(key, SECRET_OPTIONS),
};

export const serverStore = createServerStore(plain, secrets);

export type LanguagePreference = "system" | "en" | "fr";

const LANGUAGE_KEY = "opsifier.language";
const LOCK_KEY = "opsifier.lock";

export async function readLanguagePreference(): Promise<LanguagePreference> {
  const value = await AsyncStorage.getItem(LANGUAGE_KEY);
  return value === "en" || value === "fr" ? value : "system";
}

export async function writeLanguagePreference(value: LanguagePreference): Promise<void> {
  await AsyncStorage.setItem(LANGUAGE_KEY, value);
}

export async function readLockEnabled(): Promise<boolean> {
  return (await AsyncStorage.getItem(LOCK_KEY)) === "on";
}

export async function writeLockEnabled(enabled: boolean): Promise<void> {
  await AsyncStorage.setItem(LOCK_KEY, enabled ? "on" : "off");
}
