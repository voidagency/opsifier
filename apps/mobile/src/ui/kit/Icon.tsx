import { Ionicons } from "@expo/vector-icons";
import type { IconName } from "./menu";

/** An icon beside words that already say it: a screen reader passes over it. */
export function Icon({ name, size, color }: { name: IconName; size: number; color: string }) {
  return (
    <Ionicons
      name={name}
      size={size}
      color={color}
      accessible={false}
      accessibilityElementsHidden
      importantForAccessibility="no-hide-descendants"
    />
  );
}
