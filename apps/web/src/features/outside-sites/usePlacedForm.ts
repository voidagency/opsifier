import type { TFunction } from "i18next";
import { useState } from "react";
import { ApiError, isApiError } from "../../lib/api";
import { type FieldErrors, useForm } from "../../lib/forms";
import { type DraftProblems, stillRefused } from "./form";

/**
 * A form with rows, whose problems each have a place of their own. They are told from the first attempt to send it, and
 * the banner is left with what has no place.
 */
export function usePlacedForm<D extends Record<string, unknown>>({
  t,
  first,
  save,
  problemsOf,
  refusalsOf,
  hasPlace,
}: {
  t: TFunction;
  first: D;
  save: (draft: D) => Promise<void>;
  /** What keeps a form from being sent. */
  problemsOf: (draft: D) => DraftProblems;
  /** What the panel refused a form for, by the `fields` of its answer. */
  refusalsOf: (draft: D, fields: Readonly<Record<string, string>>) => DraftProblems;
  hasPlace: (field: string) => boolean;
}) {
  const [attempted, setAttempted] = useState(false);
  const [refused, setRefused] = useState<{ draft: D; problems: DraftProblems } | null>(null);
  const form = useForm<D>({
    t,
    initialValues: first,
    validate: (draft) => {
      setAttempted(true);
      // Each place finds its own among them: this one only keeps the form from being sent.
      const [problem] = Object.values(problemsOf(draft));
      return (problem === undefined ? {} : { name: problem }) as FieldErrors<keyof D & string>;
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
        setRefused({ draft, problems: refusalsOf(draft, some(true)) });
        throw new ApiError(status, code, message, some(false), params);
      }
    },
  });
  const problems: DraftProblems = {
    ...(refused === null ? {} : stillRefused(refused, form.values)),
    ...(attempted ? problemsOf(form.values) : {}),
  };
  return { form, problems };
}
