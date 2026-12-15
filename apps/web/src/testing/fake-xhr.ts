import { act } from "react";
import { vi } from "vitest";

interface Progress {
  lengthComputable: boolean;
  loaded: number;
  total: number;
}

/**
 * Stands in for the browser's XMLHttpRequest, which is how files are sent: the test says how much of
 * one has left, and what comes back.
 */
export class FakeXhr {
  static last: FakeXhr | undefined;

  readonly upload: { onprogress: ((event: Progress) => void) | null } = { onprogress: null };
  onload: (() => void) | null = null;
  onerror: (() => void) | null = null;
  onabort: (() => void) | null = null;
  status = 0;
  statusText = "";
  responseText = "";

  method = "";
  url = "";
  readonly headers: Record<string, string> = {};
  sent: unknown;

  constructor() {
    FakeXhr.last = this;
  }

  open(method: string, url: string): void {
    this.method = method;
    this.url = url;
  }

  setRequestHeader(name: string, value: string): void {
    this.headers[name] = value;
  }

  send(body: unknown): void {
    this.sent = body;
  }

  abort(): void {
    this.onabort?.();
  }

  /** This share of the file has left, from 0 to 1. */
  progress(fraction: number): void {
    act(() => this.upload.onprogress?.({ lengthComputable: true, loaded: fraction * 1000, total: 1000 }));
  }

  answer(status: number, body: unknown): void {
    this.status = status;
    this.responseText = JSON.stringify(body);
    act(() => this.onload?.());
  }
}

/** Returns the request in progress, once there is one. */
export function installFakeXhr(): { sending: () => Promise<FakeXhr> } {
  FakeXhr.last = undefined;
  vi.stubGlobal("XMLHttpRequest", FakeXhr);
  return {
    sending: () =>
      vi.waitFor(() => {
        if (FakeXhr.last?.sent === undefined) {
          throw new Error("Nothing is being sent");
        }
        return FakeXhr.last;
      }),
  };
}
