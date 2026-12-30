import { useTranslation } from "react-i18next";

const SHOWN_IMAGES = 3;

/** The images an access or a project was given: the first ones, and how many more there are. */
export function ImageNames({ images }: { images: readonly string[] }) {
  const { t } = useTranslation("registry");
  const more = images.slice(SHOWN_IMAGES);
  return (
    <span className="grid gap-0.5 font-mono text-xs">
      {images.slice(0, SHOWN_IMAGES).map((image) => (
        <span key={image} className={image === "*" ? "font-sans" : "[overflow-wrap:anywhere]"}>
          {image === "*" ? t("accesses.everyImage") : image}
        </span>
      ))}
      {more.length > 0 && (
        <span className="font-sans text-muted" title={more.join("\n")}>
          {t("accesses.moreImages", { count: more.length })}
        </span>
      )}
    </span>
  );
}
