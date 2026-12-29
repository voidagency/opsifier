import { requireOptionalNativeModule } from "expo";

/** `modules/app-switcher`, which only Android has: iOS takes its picture once the app is covered. */
const native = requireOptionalNativeModule<{ setHidden(hidden: boolean): Promise<void> }>(
  "OpsifierAppSwitcher",
);

/** Keeps what the app shows out of the phone's app switcher, or lets it back in. */
export async function hideInAppSwitcher(hidden: boolean): Promise<void> {
  await native?.setHidden(hidden);
}
