import { describe, expect, it } from "vitest";
import { readVisitLine, visitAsText, visitLogEnv, writesVisitsAsJson } from "./access-log";

/** As the proxy writes it, with the fields it is asked for. */
const line = (over: Record<string, unknown> = {}) =>
  JSON.stringify({
    ClientHost: "203.0.113.7",
    ClientUsername: "-",
    DownstreamContentSize: 19,
    DownstreamStatus: 404,
    Duration: 3_451_041,
    RequestCount: 7,
    RequestMethod: "GET",
    RequestPath: "/a",
    RequestProtocol: "HTTP/2.0",
    RouterName: "https-shop_web-0@file",
    ServiceURL: "http://shop_web:80",
    StartUTC: "2026-12-27T14:54:51.721865707Z",
    level: "info",
    msg: "",
    time: "2026-12-27T14:54:51Z",
    ...over,
  });

const shown = (over: Record<string, unknown> = {}): string => {
  const visit = readVisitLine(line(over));
  return visit === null ? "no visit" : visitAsText(visit);
};

describe("a visit the proxy wrote down as JSON", () => {
  it("reads like the proxy's own text", () => {
    expect(shown({ ClientUsername: "ada" })).toBe(
      '203.0.113.7 - ada [27/Dec/2026:14:54:51 +0000] "GET /a HTTP/2.0" 404 19 "-" "-" 7 "https-shop_web-0@file" "http://shop_web:80" 3ms',
    );
  });

  it("says as little when no route took it", () => {
    const {
      RouterName: _router,
      ServiceURL: _url,
      ...nowhere
    } = JSON.parse(line()) as Record<string, unknown>;
    const visit = readVisitLine(JSON.stringify(nowhere));
    expect(visit).toMatchObject({ router: null, sentTo: null });
    expect(visit && visitAsText(visit)).toMatch(/ 7 "-" "-" 3ms$/);
  });

  it("keeps the browser, once an owner has the proxy write it down", () => {
    const browser = 'Some "odd" browser\\1.0';
    expect(shown({ "request_User-Agent": browser, request_Referer: "https://shop.test/" })).toContain(
      ` 404 19 "https://shop.test/" ${JSON.stringify(browser)} 7 `,
    );
  });

  it("is as well told by the server's own time, which an owner may prefer", () => {
    const own = shown({ StartUTC: undefined, StartLocal: "2026-12-27T15:54:51.721865707+01:00" });
    expect(own).toContain(" [27/Dec/2026:14:54:51 +0000] ");
  });

  it("is one too without an address, as from somebody who looks for an open proxy", () => {
    expect(shown({ RequestMethod: "CONNECT", RequestPath: "" })).toContain('"CONNECT - HTTP/2.0" 404 ');
  });

  it("stays on one line and in its own place, whatever its sender put in it", () => {
    const forged =
      'x [27/Dec/2026:14:54:51 +0000] "GET / HTTP/1.1" 200 1 "-" "-" 1 "-" "-" 1ms\n198.51.100.9 - -';
    for (const over of [
      { ClientUsername: forged },
      { RequestPath: `/${forged}` },
      { ClientHost: `${forged}, 203.0.113.7` },
      { "request_User-Agent": forged },
      { RequestPath: "/a\u2028b\u0085c\td" },
    ]) {
      const text = shown(over);
      expect(text.split(/[\n\r\u0085\u2028]/)).toHaveLength(1);
      expect(text).toMatch(/ \[27\/Dec\/2026:14:54:51 \+0000\] "GET \S+ HTTP\/2\.0" 404 19 "/);
    }
  });

  it("is told from what else the proxy says", () => {
    for (const other of [
      "2026-12-27T14:54:51Z ERR no route",
      '{"level":"error","error":"no route","time":"2026-12-27T14:54:51Z"}',
      '{"ClientHost":"203.0.113.7","RequestPath":"/a"',
      "{}",
      "",
      line({ StartUTC: "one day" }),
      line({ ClientHost: "-" }),
    ]) {
      expect(readVisitLine(other)).toBeNull();
    }
  });
});

describe("the proxy's settings for its log", () => {
  const env = (names: readonly string[]) =>
    Object.entries(visitLogEnv(names)).map(([name, value]) => `${name}=${value}`);

  it("ask for JSON, and for what is read of it alone", () => {
    const asked = visitLogEnv(["SOME_TOKEN"]);
    expect(asked).toMatchObject({
      TRAEFIK_ACCESSLOG: "true",
      TRAEFIK_ACCESSLOG_FORMAT: "json",
      TRAEFIK_ACCESSLOG_FIELDS_DEFAULTMODE: "drop",
      TRAEFIK_ACCESSLOG_FIELDS_NAMES_CLIENTHOST: "keep",
    });
    expect(writesVisitsAsJson(env(["SOME_TOKEN"]))).toBe(true);
    expect(writesVisitsAsJson(["TRAEFIK_ACCESSLOG=true"])).toBe(false);
  });

  it("ask for all that is shown of a visit", () => {
    const asked = visitLogEnv([]);
    const everything = { ...(JSON.parse(line({ ClientUsername: "ada" })) as Record<string, unknown>) };
    const written = Object.entries(everything).filter(
      ([name]) =>
        /^[a-z]/.test(name) || asked[`TRAEFIK_ACCESSLOG_FIELDS_NAMES_${name.toUpperCase()}`] === "keep",
    );
    expect(readVisitLine(JSON.stringify(Object.fromEntries(written)))).toEqual(
      readVisitLine(JSON.stringify(everything)),
    );
    expect(Object.values(readVisitLine(JSON.stringify(everything)) ?? {})).toHaveLength(14);
  });

  it("leave a log that goes to a file as it was, for the program that reads it there", () => {
    expect(visitLogEnv(["TRAEFIK_ACCESSLOG_FILEPATH"])).toEqual({ TRAEFIK_ACCESSLOG: "true" });
  });

  it("leave nothing out for an owner who chose a format or fields, whom a program of theirs may need", () => {
    for (const name of ["TRAEFIK_ACCESSLOG_FORMAT", "TRAEFIK_ACCESSLOG_FIELDS_NAMES_REQUESTHOST"]) {
      expect(env([name])).toEqual(["TRAEFIK_ACCESSLOG=true", "TRAEFIK_ACCESSLOG_FORMAT=json"]);
    }
    expect(visitLogEnv(["TRAEFIK_ACCESSLOG_FIELDS_HEADERS_NAMES_USER-AGENT"])).toHaveProperty(
      "TRAEFIK_ACCESSLOG_FIELDS_DEFAULTMODE",
    );
  });
});
