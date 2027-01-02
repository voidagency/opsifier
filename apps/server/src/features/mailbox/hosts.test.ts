import { describe, expect, it } from "vitest";
import { mailAddressesIn, mailHostsIn } from "./hosts";

const hosts = (variables: Record<string, string>) =>
  mailHostsIn(Object.entries(variables).map(([key, value]) => ({ key, value })));

describe("the mail servers a service is told of", () => {
  it.each([
    [{ SMTP_HOST: "smtp.example.com" }, "smtp.example.com"],
    [{ MAIL_HOST: "ssl0.example.net:587" }, "ssl0.example.net"],
    [{ MAIL_SERVER: "Mail.Example.com." }, "mail.example.com"],
    [{ EMAIL_SMTP_RELAY: "relay.example.com" }, "relay.example.com"],
    [{ MAILER_DSN: "smtp://user:p%40ss@in.example.com:587?verify_peer=0" }, "in.example.com"],
    [{ ANYTHING: "smtps://in.example.com" }, "in.example.com"],
    [
      { MAILER_DSN: "ses+smtp://a:b@email-smtp.eu-west-1.amazonaws.com" },
      "email-smtp.eu-west-1.amazonaws.com",
    ],
    [{ RELAY: "smtp-relay.example.com:25" }, "smtp-relay.example.com"],
  ])("finds the one in %j", (variables, host) => {
    expect(hosts(variables)).toEqual([{ host, variable: Object.keys(variables)[0] }]);
  });

  it.each<Record<string, string>>([
    { MAIL_FROM_ADDRESS: "site@example.com" },
    { SMTP_USER: "site.example.com" },
    { SMTP_PASSWORD: "abc.def" },
    { MAIL_DRIVER: "smtp" },
    { MAIL_HOST: "10.0.0.5" },
    { MAIL_HOST: "mailhog" },
    { MAIL_HOST: "localhost" },
    { MAIL_HOST: "" },
    { MAIL_API_URL: "https://api.mail.example.com/v3" },
    { SITE_URL: "https://smtp.example.com" },
    { DB_HOST: "db.example.com" },
    { MAILER_DSN: "null://null" },
  ])("finds none in %j", (variables) => {
    expect(hosts(variables)).toEqual([]);
  });

  it("says each once, and never what the variable holds", () => {
    const secret = "pass-word-1";
    const found = hosts({
      SMTP_HOST: "smtp.example.com",
      MAILER_DSN: `smtp://user:${secret}@smtp.example.com`,
      BACKUP_SMTP_HOST: "other.example.com",
    });
    expect(found).toEqual([
      { host: "smtp.example.com", variable: "SMTP_HOST" },
      { host: "other.example.com", variable: "BACKUP_SMTP_HOST" },
    ]);
    expect(JSON.stringify(found)).not.toContain(secret);
    expect(mailHostsIn([{ key: null, value: "run --relay smtp.example.com:25" }])).toEqual([
      { host: "smtp.example.com", variable: "" },
    ]);
  });

  it.each([
    [{ BACKUP_SMTP_HOST: "10.0.0.5" }, "10.0.0.5"],
    [{ MAIL_HOST: "203.0.113.7:587" }, "203.0.113.7"],
    [{ MAILER_DSN: "smtp://user:p%40ss@203.0.113.7:2525?verify_peer=0" }, "203.0.113.7"],
    [{ ANYTHING: "smtps://203.0.113.7" }, "203.0.113.7"],
    [{ MAILER_DSN: "smtp://user:pass@[2001:DB8::25]:587" }, "2001:db8::25"],
    [{ SMTP_HOST: "2001:db8::25" }, "2001:db8::25"],
    [{ SMTP_HOST: "[2001:db8::25]:25" }, "2001:db8::25"],
  ])("finds the address in numbers in %j, which is the name of none", (variables, address) => {
    const mentions = Object.entries(variables).map(([key, value]) => ({ key, value }));
    expect(mailAddressesIn(mentions)).toEqual([{ host: address, variable: Object.keys(variables)[0] }]);
    expect(mailHostsIn(mentions)).toEqual([]);
  });

  it.each<Record<string, string>>([
    { SMTP_HOST: "smtp.example.com" },
    { DB_HOST: "10.0.0.5" },
    { TRUSTED_PROXIES: "10.0.0.5" },
    { API_URL: "http://10.0.0.5:8080" },
    { MAIL_API_URL: "https://203.0.113.7/v3" },
    { SMTP_PORT: "587" },
    { SMTP_PASSWORD: "10.0.0.5" },
    { MAIL_VERSION: "1.2.3.4" },
    { MAIL_ALLOWED_HOSTS: "10.0.0.5" },
    { SMTP_BIND_ADDRESS: "10.0.0.5" },
    // Itself, or nowhere.
    { SMTP_HOST: "127.0.0.1" },
    { SMTP_HOST: "::1" },
    { SMTP_HOST: "0.0.0.0" },
    { MAIL_HOST: "10.0.0.0/8" },
    { MAIL_HOST: "300.1.2.3" },
    { RELAY: "10.0.0.5" },
  ])("takes no address in %j for a mail server", (variables) => {
    expect(mailAddressesIn(Object.entries(variables).map(([key, value]) => ({ key, value })))).toEqual([]);
  });

  it("goes through what a service is given in a moment", () => {
    const started = performance.now();
    mailHostsIn([
      { key: "MAIL_HOST", value: "smtp".repeat(100_000) },
      { key: "X", value: "a+".repeat(100_000) },
    ]);
    expect(performance.now() - started).toBeLessThan(1000);
  });
});
