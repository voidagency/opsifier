import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { GATEWAY_PROGRAM, STAND_IN_PROGRAM, STATUS_PROGRAM } from "./programs";

/** The programs run for real, with stand-ins for what changes a machine's network. */
let root: string;

const TOOLS = {
  ip: `
case "$*" in
  "link add wg0 type wireguard") [ ! -e "$ROOT/no-wireguard" ] || { echo "Error: Unknown device type." >&2; exit 2; } ;;
  "-o -4 addr show dev wg0 to "*) cat "$ROOT/own" 2>/dev/null ;;
  "addr add "*) echo "$3" > "$ROOT/own" ;;
  "-o -4 addr show to 10.212.0."*) echo "9: eth1    inet 10.212.0.2/20 brd 10.212.15.255 scope global eth1" ;;
  "-o -4 addr show to 10.0.1.0/24") [ -e "$ROOT/no-project" ] || echo "7: eth0    inet 10.0.1.9/24 brd 10.0.1.255 scope global eth0" ;;
esac
echo "$*" >> "$ROOT/ip.log"`,
  wg: `
case "$*" in
  "show wg0 latest-handshakes") cat "$ROOT/met.txt" 2>/dev/null ;;
  "show wg0 endpoints") cat "$ROOT/endpoints.txt" 2>/dev/null ;;
  "syncconf wg0 "*) n=$(ls "$ROOT/tunnels" | wc -l | tr -d ' '); cp "$3" "$ROOT/tunnels/$n" ;;
esac`,
  nft: `
[ ! -e "$ROOT/no-nft" ] || { echo "Error: Could not process rule" >&2; exit 1; }
n=$(ls "$ROOT/rules" | wc -l | tr -d ' '); cat > "$ROOT/rules/$n"`,
  getent: `
shift
for name in "$@"; do
  [ ! -e "$ROOT/hosts/$name" ] || { at=$(cat "$ROOT/hosts/$name"); echo "$at STREAM $name"; echo "$at DGRAM  "; }
done`,
  date: `case "$1" in *=*) echo "=1000" ;; *) echo 1000 ;; esac`,
  // Each turn ends with one: what comes next happens then, and the program ends after the last.
  sleep: `
[ "$1" != infinity ] || exit 0
n=$(($(cat "$ROOT/turn" 2>/dev/null || echo 0) + 1)); echo "$n" > "$ROOT/turn"
[ ! -e "$ROOT/after-$n" ] || . "$ROOT/after-$n"
[ "$n" -lt "$TURNS" ] || kill -9 "$PPID"`,
};

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "programs-"));
  for (const folder of ["bin", "config", "run", "met", "hosts", "rules", "tunnels"]) {
    mkdirSync(join(root, folder));
  }
  for (const [name, script] of Object.entries(TOOLS)) {
    const path = join(root, "bin", name);
    writeFileSync(path, `#!/bin/sh${script.startsWith("\n") ? "" : "\n"}${script}\n`);
    chmodSync(path, 0o755);
  }
  write("config/address", "10.213.0.1\n");
  write("config/wg.conf", TUNNEL);
  write("config/exports", "10.213.0.11 shop_db 10.213.0.2 10.213.0.3\n10.213.0.12 shop_site 10.213.0.2\n");
  write("config/version", "one\n");
  write("hosts/shop_db", "10.0.1.7");
});

afterEach(() => rmSync(root, { recursive: true, force: true }));

const TUNNEL = `[Interface]
PrivateKey = secret
ListenPort = 51820

[Peer]
PublicKey = south=
AllowedIPs = 10.213.0.2/32
Endpoint = 203.0.113.7:51820
PersistentKeepalive = 25

[Peer]
PublicKey = west=
AllowedIPs = 10.213.0.3/32
Endpoint = 203.0.113.8:51820
PersistentKeepalive = 25
`;

const write = (path: string, text: string) => writeFileSync(join(root, path), text);
const read = (path: string) => readFileSync(join(root, path), "utf8");
const all = (folder: "rules" | "tunnels") => {
  const found: string[] = [];
  while (existsSync(join(root, folder, String(found.length)))) {
    found.push(read(`${folder}/${found.length}`));
  }
  return found;
};

function run(program: string, turns = 1, env: Record<string, string> = {}): string {
  const script = program.replace(/(?<![\w.])\/(config|run|met)\b/g, `${root}/$1`);
  try {
    return execFileSync("/bin/sh", ["-c", script], {
      env: { ...env, PATH: `${join(root, "bin")}:${process.env.PATH}`, ROOT: root, TURNS: String(turns) },
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
  } catch (error) {
    const { signal, status, stderr } = error as { signal: string | null; status: number; stderr: string };
    if (signal !== "SIGKILL") {
      return `code ${status}: ${stderr}`;
    }
    return "";
  }
}

describe("the gateway", () => {
  it("lets in who may call what, for the services it finds", () => {
    run(GATEWAY_PROGRAM);
    const [rules = "", ...more] = all("rules");
    expect(more).toEqual([]);
    expect(rules).toContain("elements = { 10.213.0.11 : 10.0.1.7 };");
    expect(rules).toContain("elements = { 10.213.0.2 . 10.213.0.11, 10.213.0.3 . 10.213.0.11 };");
    expect(rules).toContain('iifname "wg0" ip saddr . ip daddr @allowed dnat to ip daddr map @exports;');
    expect(rules).toContain('iifname "eth1" oifname "wg0" accept;');
    expect(rules).toContain("policy drop;");
    // One that is open goes on for as long as whoever opened it may call that service.
    const allowed = "ct original ip saddr . ct original ip daddr @allowed accept;";
    expect(rules).toContain(`iifname "wg0" oifname != "wg0" ct status dnat ${allowed}`);
    expect(rules).toContain(`iifname != "wg0" oifname "wg0" ct state established,related ${allowed}`);
    expect(rules).toContain("ct original ip saddr != 10.213.0.0/16 ct state established,related accept;");
    expect(rules).not.toMatch(/^ *ct state established/m);
    expect(rules).not.toContain("10.213.0.12");
    expect(read("own")).toBe("10.213.0.1/16\n");
  });

  it("follows a service whose address changes, and leaves the rules alone otherwise", () => {
    write("after-3", 'echo 10.0.1.22 > "$ROOT/hosts/shop_db"');
    write("after-5", 'rm "$ROOT/hosts/shop_db"');
    run(GATEWAY_PROGRAM, 7);
    const rules = all("rules");
    expect(rules).toHaveLength(3);
    expect(rules[1]).toContain("{ 10.213.0.11 : 10.0.1.22 }");
    // A set with nothing in it is written without its elements, or the whole of it would be turned down.
    expect(rules[2]).not.toContain("elements");
    expect(all("tunnels")).toHaveLength(1);
  });

  it("takes in new settings, without moving who it already meets", () => {
    write("met.txt", "south=\t950\nwest=\t0\n");
    write("after-2", 'echo two > "$ROOT/config/version"');
    run(GATEWAY_PROGRAM, 3);
    const [, second = ""] = all("tunnels");
    expect(second).not.toContain("203.0.113.7");
    expect(second).toContain("Endpoint = 203.0.113.8:51820");
    expect(second.match(/AllowedIPs/g)).toHaveLength(2);
  });

  it("looks for the others where it last met them, then where its settings say", () => {
    write("met/endpoints", "south=\t198.51.100.9:40002\n");
    run(GATEWAY_PROGRAM, 8);
    const [first = "", second = ""] = all("tunnels");
    expect(first).toContain("PublicKey = south=\nEndpoint = 198.51.100.9:40002\n");
    expect(first).not.toContain("203.0.113.7");
    expect(first).toContain("Endpoint = 203.0.113.8:51820");
    expect(second).toBe(TUNNEL);
  });

  it("keeps where it meets the others for the next time", () => {
    write("met.txt", "south=\t950\nwest=\t12\n");
    write("endpoints.txt", "south=\t198.51.100.9:40002\nwest=\t(none)\n");
    run(GATEWAY_PROGRAM, 6);
    expect(read("met/endpoints")).toBe("south=\t198.51.100.9:40002\n");
  });

  it("says what went wrong, and gets over it", () => {
    write("no-wireguard", "");
    run(GATEWAY_PROGRAM);
    expect(run(STATUS_PROGRAM)).toBe("no_wireguard\nError: Unknown device type.\n=1000\n");
    expect(all("tunnels")).toEqual([]);

    rmSync(join(root, "no-wireguard"));
    rmSync(join(root, "turn"));
    write("no-nft", "");
    run(GATEWAY_PROGRAM);
    expect(run(STATUS_PROGRAM)).toBe("failed\nError: Could not process rule\n=1000\n");

    rmSync(join(root, "turn"));
    write("after-2", 'rm "$ROOT/no-nft"');
    write("met.txt", "south=\t950\n");
    run(GATEWAY_PROGRAM, 3);
    expect(run(STATUS_PROGRAM)).toBe("=1000\nsouth=\t950\n");
  });
});

describe("a stand-in", () => {
  const env = { PROJECT: "10.0.1.0/24", TARGET: "10.213.0.11" };

  it("passes on what its project sends it, and nothing else", () => {
    expect(run(STAND_IN_PROGRAM, 1, env)).toBe("");
    const [rules = ""] = all("rules");
    expect(rules).toContain('iifname "eth0" ip daddr 10.0.1.9 dnat to 10.213.0.11;');
    expect(rules).toContain('iifname "eth0" oifname "eth1" ip daddr 10.213.0.11 accept;');
    expect(rules).toContain("policy drop;");
    expect(read("ip.log")).toContain("route replace 10.213.0.0/16 via 10.212.0.2 dev eth1");
  });

  it("gives up without its networks, for Docker to start it again", () => {
    write("no-project", "");
    expect(run(STAND_IN_PROGRAM, 1, env)).toContain("code 1: One of its networks is missing.");
    expect(all("rules")).toEqual([]);
  });
});
