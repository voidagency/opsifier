import { useParams } from "@tanstack/react-router";

/** The image the address names. */
export const useImageParams = () => useParams({ strict: false }) as { project: string; image: string };
