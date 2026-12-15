import { join } from "node:path";
import { type CliRuntime, runCli } from "./cli";

/** How one command line ended, and what it printed. */
export interface CliResult {
  code: number;
  stdout: string;
  stderr: string;
}

export interface TestedCli {
  /** Runs one command line with the key, as a script would: JSON, unless `--text` says otherwise. */
  run(argv: readonly string[], overrides?: Partial<CliRuntime>): Promise<CliResult>;
  /** Signs in with `login --web`, for what a key can't do. The commands after this one can use it. */
  signIn(): Promise<CliResult>;
}

/**
 * The real command line, on a panel made for a test, in a folder of its own. `approve` does what the
 * person does in the browser with the code `login --web` shows.
 */
export function cliFor(
  connection: { url: string; key: string },
  folder: string,
  approve: (code: string) => Promise<unknown>,
): TestedCli {
  async function run(argv: readonly string[], overrides: Partial<CliRuntime> = {}): Promise<CliResult> {
    let stdout = "";
    let stderr = "";
    const code = await runCli(argv, {
      env: { OPSIFIER_URL: connection.url, OPSIFIER_API_KEY: connection.key },
      isTTY: false,
      signal: new AbortController().signal,
      cwd: folder,
      credentialsFile: join(folder, "credentials.json"),
      ...overrides,
      stdout: (text) => {
        stdout += text;
      },
      stderr: (text) => {
        stderr += text;
        overrides.stderr?.(text);
      },
    });
    return { code, stdout, stderr };
  }

  return {
    run,
    async signIn() {
      let shown = "";
      let approved: Promise<unknown> | undefined;
      const result = await run(["login", "--web", connection.url], {
        env: {},
        stderr: (text) => {
          shown += text;
          const code = /[A-Z]{4}-[A-Z]{4}/.exec(shown)?.[0];
          if (code !== undefined) {
            approved ??= approve(code);
          }
        },
      });
      await approved;
      return result;
    },
  };
}

export const jsonOf = <T = unknown>(result: CliResult): T => JSON.parse(result.stdout) as T;

export const errorOf = (result: CliResult) =>
  (JSON.parse(result.stderr) as { error: { code: string; message: string; hint?: string } }).error;
