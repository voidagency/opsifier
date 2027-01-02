import { useTranslation } from "react-i18next";

/**
 * What the page of a message may do: be drawn, with the styles it holds. It runs nothing, sends nothing, and
 * fetches nothing, so the pictures that tell a sender that it was opened tell nobody.
 */
const POLICY =
  "default-src 'none'; style-src 'unsafe-inline'; img-src data:; font-src data:; form-action 'none'; base-uri 'none'";

/** First in the page, where nothing of what it says can come before. A link opens beside the panel. */
const BEFORE = `<!doctype html><meta http-equiv="Content-Security-Policy" content="${POLICY}"><meta name="referrer" content="no-referrer"><base target="_blank">`;

/** The page of a message, written by whoever sent it, in a frame that is nobody's. */
export function MessageFrame({ html, subject }: { html: string; subject: string }) {
  const { t } = useTranslation("mailbox");
  return (
    <iframe
      title={t("message.frame", { subject })}
      sandbox="allow-popups allow-popups-to-escape-sandbox"
      referrerPolicy="no-referrer"
      srcDoc={BEFORE + html}
      className="h-[65vh] min-h-80 w-full resize-y rounded-sm border bg-white"
    />
  );
}
