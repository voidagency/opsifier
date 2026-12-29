import type { StudioModel } from "@opsifier/contract";
import type { Translate } from "../../i18n/I18nProvider";
import { serverStore } from "../../state/storage";
import { confirm } from "../../ui/kit/menu";

/**
 * A model at an outside provider reads what the agent is told. The person learns it from the app and
 * agrees before their first message to that provider, then is never asked again for it. The App Store
 * wants that word for any outside AI (guideline 5.1.2), and it is theirs to give anyway.
 */
export async function agreesToProvider(
  t: Translate,
  serverId: string,
  model: Pick<StudioModel, "name" | "host" | "private"> | null,
): Promise<boolean> {
  if (model === null || model.private) {
    return true;
  }
  const provider = model.host ?? model.name;
  if (await serverStore.agreedTo(serverId, provider).catch(() => false)) {
    return true;
  }
  const agreed = await confirm(t, {
    title: t("studio.model.outsideTitle"),
    body: t("studio.model.outsideBody", { provider }),
    action: t("studio.model.outsideAgree"),
  });
  if (agreed) {
    // Not remembered, it is only asked again.
    await serverStore.agreeTo(serverId, provider).catch(() => undefined);
  }
  return agreed;
}
