import { type ComponentRef, type ReactNode, useEffect, useRef, useState } from "react";
import { Keyboard, KeyboardAvoidingView, Platform, View } from "react-native";

/** Whether the keyboard shows: what sits above it needs no room for the phone's own bottom bar then. */
export function useKeyboardShown(): boolean {
  const [shown, setShown] = useState(false);
  useEffect(() => {
    const ios = Platform.OS === "ios";
    const open = Keyboard.addListener(ios ? "keyboardWillShow" : "keyboardDidShow", () => setShown(true));
    const close = Keyboard.addListener(ios ? "keyboardWillHide" : "keyboardDidHide", () => setShown(false));
    return () => {
      open.remove();
      close.remove();
    };
  }, []);
  return shown;
}

/** A screen whose last line, where someone writes, rises with the keyboard. */
export function AboveKeyboard({ children }: { children: ReactNode }) {
  const place = useRef<ComponentRef<typeof View>>(null);
  // How far from the top of the window it starts, under a header: the keyboard is measured from there.
  const [top, setTop] = useState(0);
  return (
    <View
      ref={place}
      style={{ flex: 1 }}
      onLayout={() => place.current?.measureInWindow((_x, y) => setTop(y))}
    >
      <KeyboardAvoidingView behavior="padding" keyboardVerticalOffset={top} style={{ flex: 1 }}>
        {children}
      </KeyboardAvoidingView>
    </View>
  );
}
