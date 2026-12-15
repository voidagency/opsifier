import type { WorkspaceRun } from "../../box/workspace-run";
import type { ProjectShell } from "./shell";

/** What a program was seen to answer. */
export interface Recorded {
  stdout?: string;
  stderr?: string;
  exitCode?: number | null;
}

const linesOf = (text: string | undefined): string[] =>
  (text ?? "").split("\n").filter((line) => line !== "");

/** A project held in memory, whose manager answers what the real one was seen to. */
export class RecordedProject implements ProjectShell {
  readonly folder = ".";
  /** Every command it was given, oldest first. */
  readonly commands: string[] = [];
  readonly files: Map<string, string>;

  constructor(
    readonly lock: string,
    files: Readonly<Record<string, string>>,
    private readonly answer: (command: string) => Recorded | undefined,
  ) {
    this.files = new Map(Object.entries(files));
  }

  private start(command: string[], both: boolean): WorkspaceRun {
    const line = command.join(" ");
    this.commands.push(line);
    const recorded = this.answer(line);
    if (recorded === undefined) {
      throw new Error(`Nothing was recorded for: ${line}`);
    }
    const { stdout, stderr, exitCode = 0 } = recorded;
    return {
      exitCode,
      stdout: Buffer.from(both ? "" : (stdout ?? "")),
      truncated: false,
      tail: both ? [...linesOf(stdout), ...linesOf(stderr)] : linesOf(stderr),
    };
  }

  ask = async (command: string[]): Promise<WorkspaceRun> => this.start(command, false);
  listen = async (command: string[]): Promise<WorkspaceRun> => this.start(command, true);
  run = async (command: string[]): Promise<WorkspaceRun> => this.start(command, true);

  read = async (file: string): Promise<Buffer | null> => {
    const content = this.files.get(file);
    return content === undefined ? null : Buffer.from(content);
  };

  write = async (file: string, content: Buffer): Promise<void> => {
    this.files.set(file, content.toString("utf8"));
  };
}
