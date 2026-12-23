import { DockerDriverError } from "./driver";

/** Waits so long for Docker, which may accept a question and then never say a word. */
export async function withinDeadline<T>(work: Promise<T>, what: string, ms: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      work,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new DockerDriverError(`${what}: Docker did not answer.`)), ms);
        timer.unref();
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}
