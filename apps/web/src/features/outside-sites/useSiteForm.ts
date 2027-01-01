import { useState } from "react";
import { useTranslation } from "react-i18next";
import { ApiError, isApiError } from "../../lib/api";
import { useForm } from "../../lib/forms";
import { type DraftProblems, hasPlace, problemsOf, refusalsOf, type SiteDraft, stillRefused } from "./form";

/** The form of a site, new or not. Its problems are told from the first attempt to send it. */
export function useSiteForm(first: SiteDraft, save: (draft: SiteDraft) => Promise<void>) {
  const { t } = useTranslation(["outside-sites", "common"]);
  const [attempted, setAttempted] = useState(false);
  const [refused, setRefused] = useState<{ draft: SiteDraft; problems: DraftProblems } | null>(null);
  const form = useForm<SiteDraft>({
    t,
    initialValues: first,
    validate: (draft) => {
      setAttempted(true);
      const [problem] = Object.values(problemsOf(draft, t));
      // Each place finds its own among them: this one only keeps the form from being sent.
      return problem === undefined ? {} : { name: problem };
    },
    onSubmit: async (draft) => {
      setRefused(null);
      try {
        await save(draft);
      } catch (failure) {
        if (!isApiError(failure)) {
          throw failure;
        }
        const { status, code, message, fields, params } = failure;
        const some = (wanted: boolean) =>
          Object.fromEntries(Object.entries(fields).filter(([field]) => hasPlace(field) === wanted));
        setRefused({ draft, problems: refusalsOf(draft, some(true), t) });
        // The banner is left with what has no place of its own.
        throw new ApiError(status, code, message, some(false), params);
      }
    },
  });
  const problems: DraftProblems = {
    ...(refused === null ? {} : stillRefused(refused, form.values)),
    ...(attempted ? problemsOf(form.values, t) : {}),
  };
  return { form, problems };
}

export type SiteForm = ReturnType<typeof useSiteForm>["form"];
