import { outsideProvider, type StudioModel } from "@opsifier/contract";
import type { Translate } from "../../i18n/I18nProvider";
import { serverStore } from "../../state/storage";
import { confirm } from "../../ui/kit/menu";

/**
 * A model at an outside provider reads what the agent is told, and all that was said before in the conversation. The
 * person learns it from the app and agrees before their first message to that provider, then is never asked again for
 * it. The App Store wants that word for any outside AI (guideline 5.1.2), and it is theirs to give anyway.
 *
 * `model` is the one that reads the message. Null when nothing says which: it is asked each time then, since nothing
 * is taken for private by guessing.
 */
export async function agreesToProvider(
  t: Translate,
  serverId: string,
  model: StudioModel | null,
): Promise<boolean> {
  const provider = model === null ? undefined : outsideProvider(model);
  if (provider === null) {
    return true;
  }
  if (provider !== undefined && (await serverStore.agreedTo(serverId, provider).catch(() => false))) {
    return true;
  }
  const agreed = await confirm(t, {
    title: t("studio.model.outsideTitle"),
    body:
      provider === undefined ? t("studio.model.outsideUnknown") : t("studio.model.outsideBody", { provider }),
    action: t("studio.model.outsideAgree"),
  });
  if (agreed && provider !== undefined) {
    // Not remembered, it is only asked again.
    await serverStore.agreeTo(serverId, provider).catch(() => undefined);
  }
  return agreed;
}
