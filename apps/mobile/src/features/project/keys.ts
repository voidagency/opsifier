import { useLocalSearchParams } from "expo-router";

/** The project the address of the screen is about. */
export function useProjectName(): string {
  return String(useLocalSearchParams<{ project: string }>().project);
}
