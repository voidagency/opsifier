import type { ActionContext } from "../../core/actions";

const MAX_LOGGED_LINES = 200;
/** A client may repeat the statement that failed, and with it the data it was about to write. */
const MAX_LOGGED_CHARS = 300;

/** What a program run in a container says on its error output: logged up to a point, its first error kept. */
export class ErrorOutput {
  first: string | null = null;
  private lines = 0;

  constructor(
    private readonly ctx: Pick<ActionContext, "log">,
    private readonly isError: (line: string) => boolean,
    /** Applied to the whole line, before it is cut. */
    private readonly rewrite: (line: string) => string = String,
  ) {}

  readonly add = (raw: string): void => {
    const line = this.rewrite(raw).slice(0, MAX_LOGGED_CHARS);
    if (this.first === null && this.isError(line)) {
      this.first = line;
    }
    this.lines += 1;
    if (this.lines <= MAX_LOGGED_LINES) {
      this.ctx.log(line);
    } else if (this.lines === MAX_LOGGED_LINES + 1) {
      this.ctx.log("There is more, which is left out of this log.");
    }
  };
}

export function describeExit(program: string, exitCode: number): string {
  return exitCode === 137
    ? `The ${program} was killed, which is what happens when the server runs out of memory.`
    : `The ${program} stopped with exit code ${exitCode}.`;
}
