import { type SeriesRecipe, seriesProblem } from "@opsifier/contract";
import type { SeriesFileIssue } from "@opsifier/contract/series-file";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useNavigate, useParams } from "@tanstack/react-router";
import { Play } from "lucide-react";
import { type FormEvent, type ReactNode, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { ApiError } from "../../lib/api";
import { errorMessage, showFirstProblem } from "../../lib/forms";
import { Button, CodeEditor, ErrorState, FormBanner, SectionIntro, Skeleton } from "../../ui";
import { recipeQuery, seriesApi, seriesFile, takeSeries } from "./api";
import { recipeExamples } from "./examples";
import { useSeriesWords } from "./words";

/** What is wrong with a recipe, by the line it is on. */
function Problems({ issues }: { issues: readonly SeriesFileIssue[] }) {
  const { t } = useTranslation("series");
  const { language } = useSeriesWords();
  return (
    <FormBanner title={t("recipe.wrong")}>
      <ul className="grid gap-0.5">
        {issues.map(({ path, message, line }) => (
          <li key={`${path} ${message}`} className="whitespace-pre-line wrap-anywhere">
            {line !== null && <span className="text-ink">{t("recipe.line", { line })} </span>}
            {path !== "" && <span className="font-mono text-xs">{path} </span>}
            {seriesProblem(message, language)}
          </li>
        ))}
      </ul>
    </FormBanner>
  );
}

function RecipeForm({ given }: { given: string }) {
  const { t } = useTranslation(["series", "common"]);
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const form = useRef<HTMLFormElement>(null);
  const [text, setText] = useState(given);
  const [issues, setIssues] = useState<readonly SeriesFileIssue[]>([]);
  const [failure, setFailure] = useState<string | null>(null);
  const [pending, setPending] = useState(false);

  const start = async (recipe: SeriesRecipe, lineOf: (path: string) => number | null) => {
    try {
      const begun = await seriesApi.start(recipe);
      await takeSeries(queryClient, begun);
      await navigate({ to: "/settings/series/$series", params: { series: begun.id } });
    } catch (error) {
      const wrong = error instanceof ApiError ? Object.entries(error.fields) : [];
      if (wrong.length === 0) {
        setFailure(errorMessage(error, t));
      }
      setIssues(wrong.map(([path, message]) => ({ path, message, line: lineOf(path) })));
      showFirstProblem(form.current);
    }
  };

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (pending) {
      return;
    }
    setPending(true);
    setFailure(null);
    setIssues([]);
    try {
      const { readSeriesFile } = await seriesFile();
      const read = readSeriesFile(text);
      if (read.recipe === null) {
        setIssues(read.issues);
        showFirstProblem(form.current);
      } else {
        await start(read.recipe, read.lineOf);
      }
    } catch (error) {
      // What reads a recipe is fetched when it is first needed, and a network can fail.
      setFailure(errorMessage(error, t));
    } finally {
      setPending(false);
    }
  };

  return (
    <form ref={form} onSubmit={submit} className="grid grid-cols-[minmax(0,1fr)] gap-4" noValidate>
      {failure !== null && <FormBanner>{failure}</FormBanner>}
      {issues.length > 0 && <Problems issues={issues} />}
      <CodeEditor
        value={text}
        onChange={setText}
        label={t("recipe.label")}
        language="plain"
        invalid={issues.length > 0}
        className="h-[60vh]"
      />
      <p className="max-w-[80ch] text-sm text-muted">{t("recipe.password")}</p>
      <div>
        <Button
          type="submit"
          variant="primary"
          pending={pending}
          icon={<Play aria-hidden="true" className="size-4" />}
        >
          {t("recipe.run")}
        </Button>
      </div>
    </form>
  );
}

function FormPage({ title, children }: { title: string; children: ReactNode }) {
  const { t } = useTranslation("series");
  return (
    <div className="grid max-w-[1100px] grid-cols-[minmax(0,1fr)] gap-5 px-4 py-6 md:px-6 lg:px-8">
      <SectionIntro pictogram="test" title={title} description={t("recipe.description")} />
      {children}
    </div>
  );
}

export function NewSeriesPage() {
  const { t } = useTranslation("series");
  const { language } = useSeriesWords();
  return (
    <FormPage title={t("new")}>
      <RecipeForm given={recipeExamples[language]} />
    </FormPage>
  );
}

/** The recipe of a series there was, to be run again as it is or changed. */
export function AgainSeriesPage() {
  const { t } = useTranslation(["series", "common"]);
  const { series } = useParams({ strict: false }) as { series: string };
  const { data, isError, error, refetch } = useQuery(recipeQuery(series));
  return (
    <FormPage title={t("again")}>
      {data !== undefined ? (
        <RecipeForm key={series} given={data} />
      ) : isError ? (
        <ErrorState message={errorMessage(error, t)} onRetry={() => refetch()} />
      ) : (
        <Skeleton className="h-[60vh]" />
      )}
    </FormPage>
  );
}
