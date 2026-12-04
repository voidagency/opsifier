import { Image, useColorScheme } from "react-native";
import light from "../../assets/splash-icon.png";
import dark from "../../assets/splash-icon-dark.png";

/** The panel's ring, navy on light backgrounds and white on dark ones. */
export function Logo({ size }: { size: number }) {
  const scheme = useColorScheme();
  return (
    <Image
      source={scheme === "dark" ? dark : light}
      style={{ width: size, height: size }}
      accessibilityIgnoresInvertColors
      accessibilityElementsHidden
      importantForAccessibility="no"
    />
  );
}
