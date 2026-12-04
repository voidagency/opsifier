import { Redirect } from "expo-router";

/** An address the app does not know, from an old link: back to the start. */
export default function NotFound() {
  return <Redirect href="/" />;
}
