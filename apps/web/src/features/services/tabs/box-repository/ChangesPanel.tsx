import {
  type BoxWorkingCopy,
  isRepositoryPath,
  type RepositoryChange,
  type RepositoryChangeKind,
} from "@opsifier/contract";
import { ChevronRight, GitCommitHorizontal } from "lucide-react";
import { useId, useState } from "react";
import { useTranslation } from "react-i18next";
import { cn } from "../../../../lib/cn";
import { Badge, type BadgeTone, Button, Checkbox, FormBanner, Input } from "../../../../ui";
import { CommitDialog, type CommitTarget } from "./CommitDialog";
import { Diff } from "./Diff";
import { type Operations, whyNotChange } from "./operations";

/** Files drawn at a time. A starter project or a build left in the workspace can bring thousands. */
const PAGE = 100;
/** From this many files on, the list can be searched. */
const SEARCH_FROM = 12;

const NOTHING: ReadonlySet<string> = new Set();

const tones: Readonly<Record<RepositoryChangeKind, BadgeTone>> = {
  added: "ok",
  modified: "accent",
  deleted: "bad",
  conflicted: "busy",
  submodule: "off",
  nested: "off",
};

const withOrWithout = (set: ReadonlySet<string>, value: string, present: boolean): ReadonlySet<string> => {
  const next = new Set(set);
  if (present) {
    next.add(value);
  } else {
    next.delete(value);
  }
  return next;
};

/** A path reads by its last part first, so the folders before it step back. */
function FilePath({ path }: { path: string }) {
  const end = path.lastIndexOf("/") + 1;
  return (
    <span className="min-w-0 font-mono text-xs [overflow-wrap:anywhere]">
      <span className="text-muted">{path.slice(0, end)}</span>
      {path.slice(end)}
    </span>
  );
}

function ChangeRow({
  change,
  project,
  service,
  ticked,
  onTick,
}: {
  change: RepositoryChange;
  project: string;
  service: string;
  ticked: boolean;
  onTick: (ticked: boolean) => void;
}) {
  const { t } = useTranslation("service-box-repository");
  const [open, setOpen] = useState(false);
  const diffId = useId();
  const { path, kind, committable } = change;
  const readable = kind !== "nested" && isRepositoryPath(path);

  return (
    <li className="border-b last:border-b-0">
      <div className="flex items-start gap-3 py-2">
        <span className="mt-0.5 inline-flex">
          <Checkbox
            checked={ticked}
            disabled={!committable}
            aria-label={t("changes.choose", { path })}
            onChange={(event) => onTick(event.currentTarget.checked)}
          />
        </span>
        <span className="grid min-w-0 flex-1 justify-items-start gap-0.5">
          {readable ? (
            <button
              type="button"
              aria-expanded={open}
              aria-controls={open ? diffId : undefined}
              aria-label={t("changes.showDiff", { path })}
              onClick={() => setOpen((value) => !value)}
              className="flex min-w-0 items-start gap-1.5 text-left underline-offset-2 hover:underline"
            >
              <ChevronRight
                aria-hidden="true"
                className={cn(
                  "mt-0.5 size-3.5 shrink-0 text-muted transition-transform",
                  open && "rotate-90",
                )}
              />
              <FilePath path={path} />
            </button>
          ) : (
            <span className="flex pl-5">
              <FilePath path={path} />
            </span>
          )}
          {!committable && (
            <span className="pl-5 text-xs text-muted">
              {t(`changes.stuck.${kind === "conflicted" || kind === "nested" ? kind : "other"}`)}
            </span>
          )}
        </span>
        <Badge tone={tones[kind]}>{t(`changes.kinds.${kind}`)}</Badge>
      </div>
      {open && readable && <Diff id={diffId} project={project} service={service} path={path} />}
    </li>
  );
}

export interface ChangesPanelProps {
  copy: BoxWorkingCopy;
  /** Where the repository is in the workspace. */
  folder: string;
  operations: Operations;
  /** Why nothing can be asked for now, whatever it is. */
  busyReason: string | undefined;
}

/** The files that differ from the last commit, what changed in each, and those to make a commit of. */
export function ChangesPanel({ copy, folder, operations, busyReason }: ChangesPanelProps) {
  const { t } = useTranslation("service-box-repository");
  const { changes } = copy;
  const [chosen, setChosen] = useState(NOTHING);
  const [search, setSearch] = useState("");
  const [shown, setShown] = useState(PAGE);
  // As they were when they were chosen, whatever becomes of the files while the message is written.
  const [committing, setCommitting] = useState<CommitTarget | null>(null);
  const titleId = useId();

  const needle = search.trim().toLowerCase();
  const listed = changes.filter(({ path }) => path.toLowerCase().includes(needle));
  const rows = listed.slice(0, shown);
  const free = listed.filter(({ committable }) => committable);
  // What was ticked and has no changes any more is no part of the next commit.
  const ticked = changes.filter(({ path, committable }) => committable && chosen.has(path));
  const reason = whyNotChange(copy);

  const openCommit = () => {
    if (copy.branch !== null) {
      setCommitting({ paths: ticked.map(({ path }) => path), branch: copy.branch, head: copy.head });
    }
  };

  return (
    <section aria-labelledby={titleId} className="grid gap-4">
      <div className="grid gap-1 border-b pb-3">
        <h3 id={titleId} className="font-medium">
          {t("changes.title")}
        </h3>
        <p className="text-sm text-muted tabular-nums">
          {changes.length === 0
            ? t(copy.head === null ? "changes.noFile" : "changes.none")
            : t("changes.count", { count: changes.length + copy.changesOmitted })}
          {ticked.length > 0 && `, ${t("changes.ticked", { count: ticked.length })}`}
        </p>
      </div>

      {copy.changesOmitted > 0 && (
        <FormBanner tone="info">
          {t("changes.omitted", { count: copy.changesOmitted, kept: changes.length })}
        </FormBanner>
      )}

      {changes.length > 0 && (
        <>
          {changes.length >= SEARCH_FROM && (
            <Input
              type="search"
              value={search}
              onChange={(event) => {
                setSearch(event.currentTarget.value);
                setShown(PAGE);
              }}
              aria-label={t("changes.search")}
              placeholder={t("changes.search")}
              className="w-full sm:w-72"
            />
          )}
          {listed.length === 0 ? (
            <p className="pb-4 text-sm text-muted">{t("changes.noMatch")}</p>
          ) : (
            <ul aria-labelledby={titleId} className="-mt-2">
              {rows.map((change) => (
                <ChangeRow
                  key={change.path}
                  change={change}
                  project={operations.project}
                  service={operations.service}
                  ticked={chosen.has(change.path) && change.committable}
                  onTick={(present) => setChosen((current) => withOrWithout(current, change.path, present))}
                />
              ))}
            </ul>
          )}
          {listed.length > rows.length && (
            <div className="pb-4">
              <Button size="sm" onClick={() => setShown((current) => current + PAGE)}>
                {t("changes.more", { count: Math.min(PAGE, listed.length - rows.length) })}
              </Button>
            </div>
          )}

          {/* Stays in sight once something is ticked, however long the list is. */}
          <div
            className={cn(
              "-mt-4 flex flex-wrap items-center gap-x-3 gap-y-2 border-t pt-3",
              ticked.length > 0 && "sticky bottom-0 z-10 bg-bg pb-3",
            )}
          >
            <Button
              variant="primary"
              icon={<GitCommitHorizontal aria-hidden="true" className="size-4" />}
              disabledReason={
                busyReason ??
                (reason !== null
                  ? t(`reasons.${reason}`)
                  : ticked.length === 0
                    ? t("reasons.nothingTicked")
                    : undefined)
              }
              onClick={openCommit}
            >
              {ticked.length === 0 ? t("commit.openNone") : t("commit.open", { count: ticked.length })}
            </Button>
            {free.length > 0 && ticked.length < free.length && (
              <Button
                size="sm"
                variant="ghost"
                onClick={() => setChosen(new Set([...chosen, ...free.map(({ path }) => path)]))}
              >
                {t("changes.tickAll")}
              </Button>
            )}
            {ticked.length > 0 && (
              <Button size="sm" variant="ghost" onClick={() => setChosen(NOTHING)}>
                {t("changes.untickAll")}
              </Button>
            )}
          </div>
        </>
      )}

      {committing !== null && (
        <CommitDialog
          {...committing}
          folder={folder}
          identity={copy.identity}
          operations={operations}
          onClose={() => setCommitting(null)}
          onDone={() => {
            setCommitting(null);
            setChosen(NOTHING);
          }}
        />
      )}
    </section>
  );
}
