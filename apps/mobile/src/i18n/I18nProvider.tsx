import { getLocales } from "expo-localization";
import { createContext, type ReactNode, useCallback, useContext, useEffect, useMemo, useState } from "react";
import { type LanguagePreference, readLanguagePreference, writeLanguagePreference } from "../state/storage";
import { en, fr, type Messages } from "./messages";
import { type Language, type MessageKey, pickLanguage, translate, type Vars } from "./translate";

export type TranslationKey = MessageKey<Messages>;
export type Translate = (key: TranslationKey, vars?: Vars) => string;

interface I18nValue {
  language: Language;
  preference: LanguagePreference;
  setPreference: (preference: LanguagePreference) => void;
  t: Translate;
}

const trees = { en, fr };
const I18nContext = createContext<I18nValue | null>(null);

function systemLanguage(): Language {
  try {
    return pickLanguage(getLocales().map((locale) => locale.languageTag));
  } catch {
    return "en";
  }
}

export function I18nProvider({ children }: { children: ReactNode }) {
  const [preference, setPreferenceState] = useState<LanguagePreference>("system");

  useEffect(() => {
    readLanguagePreference()
      .then(setPreferenceState)
      .catch(() => undefined);
  }, []);

  const setPreference = useCallback((next: LanguagePreference) => {
    setPreferenceState(next);
    writeLanguagePreference(next).catch(() => undefined);
  }, []);

  const value = useMemo<I18nValue>(() => {
    const language = preference === "system" ? systemLanguage() : preference;
    const t: Translate = (key, vars) => translate(trees[language], language, key, vars);
    return { language, preference, setPreference, t };
  }, [preference, setPreference]);

  return <I18nContext.Provider value={value}>{children}</I18nContext.Provider>;
}

export function useI18n(): I18nValue {
  const value = useContext(I18nContext);
  if (value === null) {
    throw new Error("useI18n outside I18nProvider");
  }
  return value;
}

export const useT = (): Translate => useI18n().t;
