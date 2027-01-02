import { useTranslation } from "react-i18next";
import { hasPlace, problemsOf, refusalsOf, type SiteDraft } from "./form";
import { usePlacedForm } from "./usePlacedForm";

/** The form of a site, new or not. */
export function useSiteForm(first: SiteDraft, save: (draft: SiteDraft) => Promise<void>) {
  const { t } = useTranslation(["outside-sites", "common"]);
  return usePlacedForm<SiteDraft>({
    t,
    first,
    save,
    problemsOf: (draft) => problemsOf(draft, t),
    refusalsOf: (draft, fields) => refusalsOf(draft, fields, t),
    hasPlace,
  });
}

export type SiteForm = ReturnType<typeof useSiteForm>["form"];
