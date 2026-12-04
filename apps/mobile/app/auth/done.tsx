import { useRouter } from "expo-router";
import { useEffect } from "react";

/**
 * Where the panel's approval page sends the browser back: `opsifier://auth/done`, which carries no
 * secret. The sign-in screen is still underneath and already polling, so this only steps back to it.
 */
export default function AuthDone() {
  const router = useRouter();
  useEffect(() => {
    if (router.canGoBack()) {
      router.back();
    } else {
      router.replace("/");
    }
  }, [router]);
  return null;
}
