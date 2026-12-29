import type { RegistryAccessWithPassword } from "@opsifier/contract";
import { useTranslation } from "react-i18next";
import { Button, Dialog, FormBanner, MonoValue } from "../../ui";
import { Commands, loginCommand } from "./Commands";

const tones = { applied: "success", pending: "warning", stopped: "warning" } as const;

/** The one time a password is seen. It lives in the page's memory alone, and is gone once this closes. */
export function PasswordDialog({
  made,
  address,
  onClose,
}: {
  made: RegistryAccessWithPassword | null;
  address: string | null;
  onClose: () => void;
}) {
  const { t } = useTranslation("registry");
  return (
    <Dialog
      open={made !== null}
      onOpenChange={(open) => !open && onClose()}
      title={t("password.title", { name: made?.access.name })}
      description={t("password.description")}
      footer={
        <Button variant="primary" onClick={onClose}>
          {t("password.done")}
        </Button>
      }
    >
      {made !== null && (
        <div className="grid grid-cols-[minmax(0,1fr)] gap-5">
          <FormBanner tone={tones[made.settings]}>{t(`password.settings.${made.settings}`)}</FormBanner>
          <dl className="grid gap-x-6 gap-y-3 sm:grid-cols-[auto_minmax(0,1fr)]">
            <dt className="text-sm text-muted">{t("password.user")}</dt>
            <dd>
              <MonoValue value={made.access.name} copy copyLabel={t("password.copyUser")} />
            </dd>
            <dt className="text-sm text-muted">{t("password.password")}</dt>
            <dd>
              <MonoValue value={made.password} copy copyLabel={t("password.copyPassword")} />
            </dd>
          </dl>
          {address === null ? (
            <p className="text-sm text-muted">{t("password.noAddress")}</p>
          ) : (
            <div className="grid gap-1.5">
              <Commands label={t("password.login")} commands={[loginCommand(address, made.access.name)]} />
              <p className="text-xs text-muted">{t("password.loginHint")}</p>
            </div>
          )}
        </div>
      )}
    </Dialog>
  );
}
