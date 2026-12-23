import type { ManagedNode } from "@opsifier/contract";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { Button, FormBanner } from "../../ui";
import { BringInDialog, isToBring, useNamed } from "./BringInDialog";

/** What a server runs that this panel doesn't show among its services, and what would bring it in. */
export function Strays({ node }: { node: ManagedNode }) {
  const { t } = useTranslation("nodes");
  const named = useNamed();
  const [bringing, setBringing] = useState(false);
  const strays = node.details?.strays ?? [];
  if (strays.length === 0) {
    return null;
  }
  const toBring = strays.filter(isToBring);
  const taken = strays.filter((stray) => !isToBring(stray));
  return (
    <FormBanner tone="warning" title={t("strays.title", { count: strays.length })}>
      {toBring.length > 0 && (
        <>
          <p className="max-w-[70ch]">
            {t("strays.toBring", { projects: named(toBring.map(({ projectName }) => projectName)) })}
          </p>
          {node.status === "connected" && (
            <Button size="sm" className="mt-2 mb-1" onClick={() => setBringing(true)}>
              {t("strays.bringIn")}
            </Button>
          )}
        </>
      )}
      {taken.length > 0 && (
        <p className="max-w-[70ch]">
          {t("strays.name_taken", {
            services: named(taken.map(({ projectName, name }) => `${projectName}/${name}`)),
          })}
        </p>
      )}
      {bringing && <BringInDialog node={node} onClose={() => setBringing(false)} />}
    </FormBanner>
  );
}
