import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DockerDriverError, OtherProcessorError } from "./driver";
import { pullPatiently, pullTiming } from "./pull";

const UNANSWERED =
  'pull image: failed to resolve reference "images.example.com/web:2": failed to do request: Head "https://images.example.com/v2/web/manifests/2": dial tcp [64:ff9b::1]:443: connect: no route to host';

describe("pulling an image", () => {
  const { againAfterMs } = pullTiming;
  const pullImage = vi.fn<(ref: string) => Promise<void>>();
  const log = vi.fn<(line: string) => void>();
  const pull = (signal?: AbortSignal) =>
    pullPatiently({ pullImage }, "images.example.com/web:2", { signal }, log);

  beforeEach(() => {
    pullTiming.againAfterMs = [1, 2];
    pullImage.mockReset();
    log.mockReset();
  });
  afterEach(() => {
    pullTiming.againAfterMs = againAfterMs;
  });

  it("is asked again when the way to its registry was cut", async () => {
    pullImage.mockRejectedValueOnce(new DockerDriverError(UNANSWERED)).mockResolvedValueOnce();
    await pull();
    expect(pullImage).toHaveBeenCalledTimes(2);
    expect(log).toHaveBeenCalledTimes(1);
    expect(log.mock.lastCall?.[0]).toBe(`${UNANSWERED}. Its registry is asked again in 1 seconds`);
  });

  it.each([
    "pull image: unexpected EOF",
    "pull image: short read: expected 900274957 bytes but got 422985728: unexpected EOF",
    'pull image: Get "https://images.example.com/v2/": EOF',
    'pull image: Get "https://images.example.com/v2/": context deadline exceeded (Client.Timeout exceeded while awaiting headers)',
    'pull image: Get "https://images.example.com/v2/": net/http: TLS handshake timeout',
    'pull image: Get "https://images.example.com/v2/": dial tcp: lookup images.example.com on 127.0.0.11:53: server misbehaving',
    "pull image: received unexpected HTTP status: 504 Gateway Timeout",
    'pull image: failed to resolve reference "images.example.com/web:2": unexpected status from HEAD request to https://images.example.com/v2/web/manifests/2: 502 Bad Gateway',
    "pull image: received unexpected HTTP status: 503 Service Unavailable",
  ])("is asked again when the registry is away for a moment: %s", async (said) => {
    pullImage.mockRejectedValueOnce(new DockerDriverError(said)).mockResolvedValueOnce();
    await pull();
    expect(pullImage).toHaveBeenCalledTimes(2);
  });

  it("is asked again whatever the image is called", async () => {
    const said =
      'pull image: failed to resolve reference "images.example.com/tls/x509-certificate:2": failed to do request: Head "https://images.example.com/v2/tls/x509-certificate/manifests/2": dial tcp 203.0.113.9:443: connect: connection refused';
    pullImage.mockRejectedValueOnce(new DockerDriverError(said)).mockResolvedValueOnce();
    await pull();
    expect(pullImage).toHaveBeenCalledTimes(2);
  });

  it("fails like the last try once it was asked three times", async () => {
    pullImage
      .mockRejectedValueOnce(new DockerDriverError("pull image: unexpected EOF"))
      .mockRejectedValueOnce(new DockerDriverError(UNANSWERED))
      .mockRejectedValue(new DockerDriverError("pull image: dial tcp 203.0.113.9:443: i/o timeout"));
    await expect(pull()).rejects.toThrow("i/o timeout");
    expect(pullImage).toHaveBeenCalledTimes(3);
    expect(log).toHaveBeenCalledTimes(2);
  });

  it.each([
    [
      "a refusal",
      new DockerDriverError("pull image: pull access denied for web, repository does not exist", 404),
    ],
    [
      "a version that isn't there",
      new DockerDriverError("pull image: images.example.com/web:2: not found", 404),
    ],
    ["another processor", new OtherProcessorError("The image is not made for this server's processor.")],
    [
      "a registry without HTTPS",
      new DockerDriverError(
        'pull image: failed to resolve reference "images.example.com/web:2": failed to do request: Head "https://images.example.com/v2/web/manifests/2": http: server gave HTTP response to HTTPS client',
      ),
    ],
    [
      "a certificate",
      new DockerDriverError(
        'pull image: failed to do request: Head "https://images.example.com/v2/": tls: failed to verify certificate: x509: certificate has expired',
      ),
    ],
  ])("takes %s for an answer", async (_, error) => {
    pullImage.mockRejectedValue(error);
    await expect(pull()).rejects.toBe(error);
    expect(pullImage).toHaveBeenCalledTimes(1);
    expect(log).not.toHaveBeenCalled();
  });

  it("speaks of no other try when it was cancelled in the middle of one", async () => {
    const cancelled = new AbortController();
    pullImage.mockImplementation(async () => {
      cancelled.abort(new Error("cancelled by somebody"));
      throw new DockerDriverError("pull image: read tcp: connection reset by peer");
    });
    await expect(pull(cancelled.signal)).rejects.toThrow("cancelled by somebody");
    expect(pullImage).toHaveBeenCalledTimes(1);
    expect(log).not.toHaveBeenCalled();
  });

  it("ends as soon as it is cancelled, while it waits to ask again", async () => {
    pullTiming.againAfterMs = [60_000];
    pullImage.mockRejectedValue(new DockerDriverError(UNANSWERED));
    const cancelled = new AbortController();
    const pulled = pull(cancelled.signal);
    await vi.waitFor(() => expect(log).toHaveBeenCalled());
    cancelled.abort();
    await expect(pulled).rejects.toThrow();
    expect(pullImage).toHaveBeenCalledTimes(1);
  });
});
