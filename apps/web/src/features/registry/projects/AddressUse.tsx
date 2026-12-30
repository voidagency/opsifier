import { useQuery } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import { FormBanner } from "../../../ui";
import { sharesQuery } from "./api";

/** Says how many services of this panel take their image at an address that is about to go. */
export function AddressUse({ project, service, host }: { project: string; service: string; host: string }) {
  const { t } = useTranslation("registry");
  const { data } = useQuery(sharesQuery(project, service));
  const services = data?.addresses.find((address) => address.host === host)?.services ?? 0;
  const missing = data?.missing ?? [];
  if (services === 0 && missing.length === 0) {
    return null;
  }
  return (
    <FormBanner tone="warning">
      <span className="grid gap-1">
        {services > 0 && <span>{t("domains.used", { count: services })}</span>}
        {missing.length > 0 && <span>{t("shares.missing", { servers: missing.join(", ") })}</span>}
      </span>
    </FormBanner>
  );
}
