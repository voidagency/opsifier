import { GATEWAY_ADDRESS, LOCAL_SUBNET, SHARED_SUBNET } from "./names";

/** Where the gateway finds what `config.ts` writes. */
export const CONFIG_FOLDER = "/config";
/** Where it keeps, for the next time it starts, at which address it last met each of the others. */
export const MET_FOLDER = "/met";
export const CONFIG_FILES = {
  /** WireGuard's own, with this server's private key. */
  tunnel: "wg.conf",
  address: "address",
  /** One line per service others can call: its address, where Docker finds it here, then who can call it. */
  exports: "exports",
  /** Names all of the above. Written last, and what the gateway looks at. */
  version: "version",
} as const;

/** What the tunnel leaves of an Ethernet frame. */
const TUNNEL_MTU = 1420;
/**
 * WireGuard makes sure of the other end every two minutes while anything goes through, and lets go of what
 * it agreed with it after three.
 */
export const MET_SECONDS = 180;
/** How many turns, of two seconds, a gateway that starts looks for the others where they last were. */
const LOOK_ROUNDS = 8;

/**
 * The gateway: the server's end of the tunnel to each of the others. It goes on without the panel, and by
 * itself after a reboot, from the files the panel last wrote.
 *
 * A database has no fixed address among its project, and gets another each time it starts, so the names are
 * looked up again every other second. The rules are only replaced when they come out different, all at once.
 *
 * A server behind a router is met on an address nobody knows until it came by itself. So while one is met,
 * its address stays what it is, whatever the file says; and a gateway that starts first looks for each where
 * it last was, then where the file says.
 *
 * What comes out of the tunnel goes to a service only when its sender may call that one, and anything else
 * is turned down at once rather than left waiting. That holds for a connection that is already open too: it
 * ends with the permission it was opened with. Into the tunnel go only what the stand-ins send, which are
 * alone on their network: a container of a project can't use the gateway as its way out.
 *
 * Which interface a packet came by is not asked on its way out: a kernel older than 5.7 can't say.
 */
export const GATEWAY_PROGRAM = `
umask 077
until ip link add wg0 type wireguard 2>/run/said; do
  { echo no_wireguard; cat /run/said; } > /run/problem
  cat /run/said >&2
  sleep 30
done
rm -f /run/problem
applied=
names=
rules=
last=
round=0
cat ${MET_FOLDER}/endpoints 2>/dev/null > /run/known
while :; do
  round=$((round + 1))
  case $round in
    ${LOOK_ROUNDS}) : > /run/known; applied= ;;
    *[05])
      wg show wg0 latest-handshakes > /run/met
      wg show wg0 endpoints | awk -v now="$(date +%s)" '
        FILENAME == ARGV[1] { if (now - $2 < ${MET_SECONDS}) met[$1]; next }
        $1 in met' /run/met - > /run/ends
      [ ! -s /run/ends ] || cmp -s /run/ends ${MET_FOLDER}/endpoints || cat /run/ends > ${MET_FOLDER}/endpoints ;;
  esac
  { read -r version < ${CONFIG_FOLDER}/${CONFIG_FILES.version}; } 2>/dev/null || version=
  if [ -n "$version" ] && [ "$version" != "$applied" ]; then
    own=$(cat ${CONFIG_FOLDER}/${CONFIG_FILES.address})
    wg show wg0 latest-handshakes > /run/met
    awk -v now="$(date +%s)" '
      FILENAME == ARGV[1] { if (now - $2 < ${MET_SECONDS}) met[$1]; next }
      FILENAME == ARGV[2] { known[$1] = $2; next }
      $1 == "PublicKey" { peer = $3 }
      $1 == "Endpoint" && (peer in met || peer in known) { next }
      { print }
      $1 == "PublicKey" && !(peer in met) && peer in known { print "Endpoint = " known[peer] }
      ' /run/met /run/known ${CONFIG_FOLDER}/${CONFIG_FILES.tunnel} > /run/tunnel
    if wg syncconf wg0 /run/tunnel 2>/run/said &&
      { ip -o -4 addr show dev wg0 to "$own/32" | grep -q . || ip addr add "$own/16" dev wg0; } 2>>/run/said &&
      ip link set wg0 mtu ${TUNNEL_MTU} up 2>>/run/said; then
      inner=$(ip -o -4 addr show to ${GATEWAY_ADDRESS}/32 | awk '{print $2; exit}')
      names=$(cut -d' ' -f2 ${CONFIG_FOLDER}/${CONFIG_FILES.exports})
      applied=$version
      last=
      rm -f /run/problem
    else
      { echo failed; cat /run/said; } > /run/problem
      cat /run/said >&2
    fi
  fi
  found=$(getent ahostsv4 $names 2>/dev/null)
  if [ -n "$applied" ] && [ "$applied $found" != "$last" ]; then
    next=$(printf '%s\\n' "$found" | awk -v inner="$inner" '
      FILENAME != ARGV[2] { if ($2 == "STREAM" && $3 != "" && !($3 in at)) at[$3] = $1; next }
      $2 in at {
        map = map (map == "" ? "" : ", ") $1 " : " at[$2]
        for (i = 3; i <= NF; i++) pairs = pairs (pairs == "" ? "" : ", ") $i " . " $1
      }
      END {
        pair = "ct original ip saddr . ct original ip daddr @allowed"
        print "table ip private {}"
        print "delete table ip private"
        print "table ip private {"
        print "  map exports { type ipv4_addr : ipv4_addr;" (map == "" ? "" : " elements = { " map " };") " }"
        print "  set allowed { type ipv4_addr . ipv4_addr;" (pairs == "" ? "" : " elements = { " pairs " };") " }"
        print "  chain in { type nat hook prerouting priority dstnat; policy accept;"
        print "    iifname \\"wg0\\" ip saddr . ip daddr @allowed dnat to ip daddr map @exports; }"
        print "  chain out { type nat hook postrouting priority srcnat; policy accept;"
        print "    oifname \\"wg0\\" masquerade;"
        print "    ct original ip daddr ${SHARED_SUBNET} masquerade; }"
        print "  chain pass { type filter hook forward priority filter; policy drop;"
        print "    ct original ip saddr != ${SHARED_SUBNET} ct state established,related accept;"
        print "    iifname \\"wg0\\" oifname != \\"wg0\\" ct status dnat " pair " accept;"
        print "    iifname != \\"wg0\\" oifname \\"wg0\\" ct state established,related " pair " accept;"
        if (inner != "") print "    iifname \\"" inner "\\" oifname \\"wg0\\" accept;"
        print "    iifname \\"wg0\\" meta l4proto tcp reject with tcp reset;"
        print "    iifname \\"wg0\\" reject; }"
        print "  chain fit { type filter hook forward priority mangle; policy accept;"
        print "    oifname \\"wg0\\" tcp flags syn tcp option maxseg size set rt mtu; }"
        print "}"
      }' - ${CONFIG_FOLDER}/${CONFIG_FILES.exports})
    if [ "$next" = "$rules" ]; then
      last="$applied $found"
    elif printf '%s\\n' "$next" | nft -f - 2>/run/said; then
      rules=$next
      last="$applied $found"
      rm -f /run/problem
    else
      { echo failed; cat /run/said; } > /run/problem
      cat /run/said >&2
    fi
  fi
  sleep 2
done
`;

/**
 * A stand-in: a container on a project's network that answers to the names of a service another server
 * runs, and passes on whatever is sent to it. It holds nothing and does nothing but sleep: the kernel does
 * the work.
 */
export const STAND_IN_PROGRAM = `
set -eu
project=$(ip -o -4 addr show to "$PROJECT" | awk '{print $2; exit}')
own=$(ip -o -4 addr show to "$PROJECT" | awk '{split($4, at, "/"); print at[1]; exit}')
inner=$(ip -o -4 addr show to ${LOCAL_SUBNET} | awk '{print $2; exit}')
if [ -z "$own" ] || [ -z "$inner" ]; then
  echo "One of its networks is missing." >&2
  exit 1
fi
ip route replace ${SHARED_SUBNET} via ${GATEWAY_ADDRESS} dev "$inner"
nft -f - <<RULES
table ip private {}
delete table ip private
table ip private {
  chain in { type nat hook prerouting priority dstnat; policy accept;
    iifname "$project" ip daddr $own dnat to $TARGET; }
  chain out { type nat hook postrouting priority srcnat; policy accept;
    oifname "$inner" masquerade; }
  chain pass { type filter hook forward priority filter; policy drop;
    ct state established,related accept;
    iifname "$project" oifname "$inner" ip daddr $TARGET accept; }
}
RULES
exec sleep infinity
`;

/** What the panel asks a gateway: what went wrong, the time, then when each of the others was last met. */
export const STATUS_PROGRAM = `
cat /run/problem 2>/dev/null
date +=%s
wg show wg0 latest-handshakes 2>/dev/null
exit 0
`;
