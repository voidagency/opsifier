import { afterEach, describe, expect, it, vi } from "vitest";
import { type FakeXhr, installFakeXhr } from "../testing/fake-xhr";
import { ApiError, api, isApiError, setUnauthorizedHandler } from "./api";
import { keepSessionBinding } from "./session-binding";

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

function stubFetch(response: Response | Error): ReturnType<typeof vi.fn> {
  const fetchMock = vi.fn(async () => {
    if (response instanceof Error) {
      throw response;
    }
    return response;
  });
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

async function failure(promise: Promise<unknown>): Promise<ApiError> {
  const error = await promise.then(
    () => {
      throw new Error("expected the request to fail");
    },
    (cause: unknown) => cause,
  );
  expect(isApiError(error)).toBe(true);
  return error as ApiError;
}

afterEach(() => {
  vi.unstubAllGlobals();
  setUnauthorizedHandler(undefined);
});

describe("api error mapping", () => {
  it("carries the API's code, message and fields on a validation failure", async () => {
    stubFetch(
      jsonResponse(400, {
        error: {
          code: "validation_failed",
          message: "Some fields need attention.",
          fields: { email: "Invalid email", password: "Use at least 12 characters" },
        },
      }),
    );

    const error = await failure(api.post("/auth/setup", { body: { email: "x" } }));

    expect(error).toBeInstanceOf(ApiError);
    expect(error.status).toBe(400);
    expect(error.code).toBe("validation_failed");
    expect(error.message).toBe("Some fields need attention.");
    expect(error.fields).toEqual({ email: "Invalid email", password: "Use at least 12 characters" });
  });

  it("gives an empty field map when the API sends none", async () => {
    stubFetch(jsonResponse(401, { error: { code: "two_factor_required", message: "Code needed." } }));

    const error = await failure(api.post("/auth/login"));

    expect(error.status).toBe(401);
    expect(error.code).toBe("two_factor_required");
    expect(error.fields).toEqual({});
    expect(error.isNetworkError).toBe(false);
  });

  it("reports a body that is not JSON as a bad response", async () => {
    stubFetch(new Response("<html>Oops</html>", { status: 500, statusText: "Server Error" }));

    const error = await failure(api.get("/system/info"));

    expect(error.status).toBe(500);
    expect(error.code).toBe("bad_response");
    expect(error.fields).toEqual({});
  });

  it("treats a gateway error page as the server being unreachable", async () => {
    stubFetch(new Response("<html>Bad gateway</html>", { status: 502, statusText: "Bad Gateway" }));

    const error = await failure(api.get("/system/info"));

    expect(error.status).toBe(502);
    expect(error.isNetworkError).toBe(true);
  });

  it("reports JSON that is not the error shape as a bad response", async () => {
    stubFetch(jsonResponse(500, { oops: true }));

    const error = await failure(api.get("/system/info"));

    expect(error.status).toBe(500);
    expect(error.code).toBe("bad_response");
  });

  it("marks a request that never reached the server", async () => {
    stubFetch(new TypeError("Failed to fetch"));

    const error = await failure(api.get("/auth/session"));

    expect(error.status).toBe(0);
    expect(error.code).toBe("network");
    expect(error.isNetworkError).toBe(true);
  });

  it("lets an abort through untouched", async () => {
    const controller = new AbortController();
    const abort = new DOMException("Aborted", "AbortError");
    stubFetch(abort);
    controller.abort();

    await expect(api.get("/system/info", { signal: controller.signal })).rejects.toBe(abort);
  });

  it("treats a response that fails its schema as a bad response", async () => {
    stubFetch(jsonResponse(200, { unexpected: true }));
    const schema = {
      parse: (data: unknown) => {
        throw new Error(`not valid: ${JSON.stringify(data)}`);
      },
    };

    const error = await failure(api.get("/system/info", { schema }));

    expect(error.status).toBe(200);
    expect(error.code).toBe("bad_response");
  });

  it("returns the parsed body on success and sends JSON", async () => {
    const fetchMock = stubFetch(jsonResponse(200, { ok: true }));

    await expect(
      api.post<{ ok: boolean }>("/auth/login", { body: { email: "a@b.c" }, query: { keep: 1, skip: null } }),
    ).resolves.toEqual({ ok: true });

    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe("/api/v1/auth/login?keep=1");
    expect(init.method).toBe("POST");
    expect(init.body).toBe(JSON.stringify({ email: "a@b.c" }));
  });
});

describe("the unauthorized handler", () => {
  it("runs when a signed-in request comes back 401", async () => {
    const handler = vi.fn();
    setUnauthorizedHandler(handler);
    stubFetch(jsonResponse(401, { error: { code: "unauthorized", message: "Sign in." } }));

    await failure(api.get("/system/info"));

    expect(handler).toHaveBeenCalledOnce();
  });

  it("stays out of the sign-in endpoints, where a 401 is the answer", async () => {
    const handler = vi.fn();
    setUnauthorizedHandler(handler);
    stubFetch(jsonResponse(401, { error: { code: "invalid_credentials", message: "Wrong password." } }));

    await failure(api.post("/auth/login", { body: {} }));

    expect(handler).not.toHaveBeenCalled();
  });
});

describe("a file being sent", () => {
  const file = new Blob(["content"]);

  it("goes as the body of the request, and tells how far it has got", async () => {
    keepSessionBinding("the second secret");
    const xhr = installFakeXhr();
    const shares: number[] = [];
    const result = api.upload("POST", "/projects/shop/services/db/import/sql/upload", file, {
      query: { fileName: "dump & co.sql", skip: undefined },
      onProgress: (fraction) => shares.push(fraction),
      schema: { parse: (data) => ({ read: data }) },
    });
    const sending = await xhr.sending();

    expect([sending.method, sending.url, sending.sent]).toEqual([
      "POST",
      "/api/v1/projects/shop/services/db/import/sql/upload?fileName=dump+%26+co.sql",
      file,
    ]);
    expect(sending.headers).toEqual({
      Accept: "application/json",
      "Content-Type": "application/octet-stream",
      "X-Opsifier-Binding": "the second secret",
    });
    sending.progress(0.25);
    sending.progress(1);
    sending.answer(202, { id: "a1" });

    expect(await result).toEqual({ read: { id: "a1" } });
    expect(shares).toEqual([0.25, 1]);
    keepSessionBinding(undefined);
  });

  it("is refused like any other request", async () => {
    const handler = vi.fn();
    setUnauthorizedHandler(handler);
    const xhr = installFakeXhr();
    const refused = failure(api.upload("PUT", "/source/upload", file));
    (await xhr.sending()).answer(400, {
      error: {
        code: "upload_rejected",
        message: "No.",
        fields: { fileName: "Bad name" },
        params: { limit: 3 },
      },
    });
    expect(await refused).toMatchObject({
      status: 400,
      code: "upload_rejected",
      fields: { fileName: "Bad name" },
      params: { limit: 3 },
    });

    const signedOut = failure(api.upload("PUT", "/source/upload", file));
    (await xhr.sending()).answer(401, { error: { code: "unauthorized", message: "Sign in." } });
    await signedOut;
    expect(handler).toHaveBeenCalledOnce();
  });

  it("says when the server could not be reached, whichever way that shows", async () => {
    const xhr = installFakeXhr();
    const cut = failure(api.upload("PUT", "/source/upload", file));
    (await xhr.sending()).onerror?.();
    expect((await cut).isNetworkError).toBe(true);

    const gateway = failure(api.upload("PUT", "/source/upload", file));
    const sending = await xhr.sending();
    sending.status = 502;
    sending.onload?.();
    expect((await gateway).isNetworkError).toBe(true);
  });

  it("recognizes a proxy that still allows a minute, whichever way it cuts the file off", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const cut = async (afterMs: number, how: (sending: FakeXhr) => void): Promise<string> => {
      const xhr = installFakeXhr();
      const result = failure(api.upload("PUT", "/source/upload", file));
      const sending = await xhr.sending();
      vi.setSystemTime(Date.now() + afterMs);
      how(sending);
      return (await result).code;
    };
    const closed = (sending: FakeXhr) => sending.onerror?.();
    const page = (status: number) => (sending: FakeXhr) => {
      Object.assign(sending, { status, responseText: "Client Closed Request" });
      sending.onload?.();
    };

    expect(await cut(60_100, closed)).toBe("upload_cut_off");
    expect(await cut(60_100, page(502))).toBe("upload_cut_off");
    expect(await cut(60_100, page(499))).toBe("upload_cut_off");
    expect(await cut(20_000, page(502))).toBe("network");
    expect(await cut(300_000, closed)).toBe("network");
    expect(
      await cut(60_100, (sending) =>
        sending.answer(409, { error: { code: "service_busy", message: "Busy." } }),
      ),
    ).toBe("service_busy");
    vi.useRealTimers();
  });

  it("stops when it is told to, with the reason it was given", async () => {
    const xhr = installFakeXhr();
    const controller = new AbortController();
    const result = api.upload("PUT", "/source/upload", file, { signal: controller.signal });
    await xhr.sending();
    controller.abort();
    await expect(result).rejects.toBe(controller.signal.reason);

    const again = installFakeXhr();
    await expect(api.upload("PUT", "/source/upload", file, { signal: controller.signal })).rejects.toBe(
      controller.signal.reason,
    );
    await expect(Promise.race([again.sending(), Promise.resolve("nothing sent")])).resolves.toBe(
      "nothing sent",
    );
  });
});

describe("request addresses", () => {
  it.each([
    ["a step up", "/projects/../users"],
    ["a step up the browser decodes", "/projects/%2e%2e/users"],
    ["a step in place", "/projects/./users"],
    ["a query cut into the path", "/projects/web/stop?/messages"],
    ["a fragment", "/projects/web#/messages"],
    ["a backslash", "/projects\\..\\users"],
    ["a tab the browser drops, leaving a step up", "/projects/staging/services/web/.\t./.\t./prod"],
    ["a line break the browser drops", "/projects/.\n./users"],
    ["a carriage return the browser drops", "/projects/.\r./users"],
    ["another control character", "/projects/web\u0000/users"],
    ["a step up the browser makes of a trailing space", "/projects/x/%2e%2e "],
  ])("never sends a path with %s", async (_, path) => {
    const fetchMock = stubFetch(jsonResponse(200, {}));

    const error = await failure(api.post(path));

    expect(error.code).toBe("invalid_request");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("sends a query as a query, and a plain path as it is", async () => {
    const fetchMock = stubFetch(jsonResponse(200, { ok: true }));

    await api.get("/projects/shop/services/web/script-runs", { query: { limit: 25 } });

    expect(fetchMock).toHaveBeenCalledWith(
      "/api/v1/projects/shop/services/web/script-runs?limit=25",
      expect.anything(),
    );
  });
});
