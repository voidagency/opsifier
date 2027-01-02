import {
  type OutsideHandover,
  type OutsideLanguage,
  type OutsideSite,
  outsideHandoverWords,
} from "@opsifier/contract";
import type { ReactNode } from "react";

const prose = "text-sm whitespace-pre-line wrap-anywhere";

function Part({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section className="grid grid-cols-1 gap-2" aria-label={title}>
      <h4 className="font-medium">{title}</h4>
      {children}
    </section>
  );
}

/** What they are given, as they read it. The same words are in the files that are downloaded. */
export function Document({
  site,
  handover,
  language,
}: {
  site: Pick<OutsideSite, "name" | "host">;
  handover: OutsideHandover;
  language: OutsideLanguage;
}) {
  const words = outsideHandoverWords[language];
  const { version, reference, brings, steps, checks, back, proofs } = handover;
  const title = words.title(site.name, version);
  return (
    <article
      lang={language}
      aria-label={title}
      className="grid grid-cols-1 gap-6 border bg-raised p-4 md:p-6"
    >
      <header>
        <h3 className="text-md font-medium wrap-anywhere">{title}</h3>
        <p className="text-sm text-muted wrap-anywhere">
          https://{site.host}
          {reference !== null && (
            <span className="block">
              {words.reference}
              {words.colon} {reference}
            </span>
          )}
        </p>
      </header>
      <Part title={words.brings}>
        <p className={prose}>{brings}</p>
      </Part>
      <Part title={words.steps}>
        <ol className="grid list-decimal grid-cols-1 gap-3 pl-5 text-sm">
          {steps.map(({ text, commands }, index) => (
            // biome-ignore lint/suspicious/noArrayIndexKey: what is given to them never moves, and two steps may be the same.
            <li key={index} className="min-w-0">
              <p className={prose}>{text}</p>
              {commands !== null && (
                <pre className="mt-1.5 border bg-wash p-2.5 font-mono text-xs whitespace-pre-wrap wrap-anywhere">
                  {commands}
                </pre>
              )}
            </li>
          ))}
        </ol>
      </Part>
      <Part title={words.checks}>
        <ul className="border-t">
          {checks.map(({ gesture, expected }, index) => (
            <li
              // biome-ignore lint/suspicious/noArrayIndexKey: as above.
              key={index}
              className="grid grid-cols-1 gap-x-6 gap-y-1 border-b py-2 sm:grid-cols-2"
            >
              <p className={prose}>{gesture}</p>
              <p className={`${prose} text-muted`}>
                <span className="sr-only">{words.expected}: </span>
                {expected}
              </p>
            </li>
          ))}
        </ul>
      </Part>
      <Part title={words.back}>
        <p className={prose}>{back}</p>
      </Part>
      {proofs.length > 0 && (
        <Part title={words.proofs}>
          <ul className="grid list-disc grid-cols-1 gap-1 pl-5 text-sm">
            {proofs.map(({ text, url }, index) => (
              // biome-ignore lint/suspicious/noArrayIndexKey: as above.
              <li key={index} className="wrap-anywhere">
                {url === null ? (
                  text
                ) : (
                  <a
                    href={url}
                    target="_blank"
                    rel="noreferrer noopener"
                    className="underline underline-offset-4"
                  >
                    {text}
                  </a>
                )}
              </li>
            ))}
          </ul>
        </Part>
      )}
    </article>
  );
}
