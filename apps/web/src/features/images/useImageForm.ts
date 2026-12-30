import type { ImageSettings } from "@opsifier/contract";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { useForm } from "../../lib/forms";
import { type DraftProblems, draftOf, type ImageDraft, newDraft, problemsOf } from "./draft";

const NONE: DraftProblems = {};

/** The form of an image, new or not. Its problems are told from the first attempt to send it. */
export function useImageForm(
  /** The image, or what a new one starts from. */
  start: { settings: ImageSettings } | { registry: string },
  onSubmit: (draft: ImageDraft) => Promise<ImageSettings>,
) {
  const { t } = useTranslation(["images", "common"]);
  const [attempted, setAttempted] = useState(false);
  const named = "registry" in start;
  const [first] = useState(() => (named ? newDraft(start.registry) : draftOf(start.settings)));
  const form = useForm<ImageDraft>({
    t,
    initialValues: first,
    validate: (values) => {
      setAttempted(true);
      const [problem] = Object.values(problemsOf(values, t, named));
      // Each field finds its own among them: this one only keeps the form from being sent.
      return problem === undefined ? {} : { name: problem };
    },
    onSubmit: async (values) => {
      const saved = await onSubmit(values);
      form.reset(draftOf(saved));
      setAttempted(false);
    },
  });
  return { form, problems: attempted ? problemsOf(form.values, t, named) : NONE };
}
