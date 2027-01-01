import {
  dateThere,
  MAX_OUTSIDE_LOG_MISSING,
  nextDay,
  type OutsideAnswers,
  type OutsideLogCount,
  type OutsideLogNumbers,
  outsideLogNumbers,
} from "@opsifier/contract";
import type { Job } from "../outside-deliveries/exchange";

/** How many of the addresses that were not found are told apart. Those of a robot that tries all it can are endless. */
const MOST_APART = 20_000;
/** As many letters and digits in a row are a key, and not a word of an address. */
const KEY_LENGTH = 24;
/** So are as many that go from small to capital letters as nobody writes, with what such keys have in between. */
const MIXED_KEY_LENGTH = 20;

/**
 * What reads an access log on the server of its site, line by line, in the language of `awk`: any Linux has one, and
 * not all of them have the same. What it is given is in `MARKS`, when each day begins and when the last one ends, in
 * `EXCEPT`, when each moment to leave out begins and ends, all in seconds, in `AGENT` and in `PATHS`, one a line.
 *
 * All that goes out of there is what it prints, a word and numbers on each line. It names addresses as well, for a
 * person to put right what is missing: see `plain` for what is taken out of them. There is no apostrophe in it, since
 * it stands between two in a program for `sh`.
 */
export const COUNTER = String.raw`
# Seconds since 1970 of a time such as [31/Dec/2026:14:01:02 +0100].
function instant(text,   d, m, y, days, zone) {
  m = (index("JanFebMarAprMayJunJulAugSepOctNovDec", substr(text, 5, 3)) + 2) / 3
  if (m < 1 || m != int(m)) return -1
  d = substr(text, 2, 2); y = substr(text, 9, 4) - (m < 3)
  days = 365 * y + int(y / 4) - int(y / 100) + int(y / 400)
  days += int((153 * (m + (m > 2 ? -3 : 9)) + 2) / 5) + d - 719469
  zone = substr(text, 24, 2) * 3600 + substr(text, 26, 2) * 60
  if (substr(text, 23, 1) == "-") zone = -zone
  return days * 86400 + substr(text, 14, 2) * 3600 + substr(text, 17, 2) * 60 + substr(text, 20, 2) - zone
}

# An address as it may leave this server: a * stands for what could name somebody, or open something.
function plain(path) {
  # A "?" that was sent as %3F is a part of the address, and what follows it is still what somebody typed.
  sub(/%(25)*3[Ff].*/, "", path)
  gsub(/(=|%(25)*3[Dd])[^\/]+/, "=*", path)
  gsub(/[^\/]*(@|%(25)*40)[^\/]*/, "*", path)
  gsub(/[^!-~]/, "*", path)
  gsub(uuid, "*", path)
  path = hide(hide(path, mixed), long)
  return length(path) > 200 ? substr(path, 1, 200) "*" : path
}

# Puts a * in place of whatever in an address is as long as a key, and looks like one.
function hide(path, run,   out, piece) {
  while (match(path, run)) {
    piece = substr(path, RSTART, RLENGTH)
    out = out substr(path, 1, RSTART - 1) ((run == long ? piece ~ /[0-9]/ : isMixed(piece)) ? "*" : piece)
    path = substr(path, RSTART + RLENGTH)
  }
  return out path
}

# Whether its words and numbers, such as "Annual", "Report" and "2026", are less than three characters long, all in all.
function isMixed(run) {
  gsub(/%[0-9A-Fa-f][0-9A-Fa-f]/, "-", run)
  if (run !~ /[a-z]/ || run !~ /[A-Z]/) return 0
  return gsub(/[A-Za-z0-9]/, "&", run) < 3 * gsub(/[A-Z]?[a-z]+|[A-Z]+|[0-9]+/, "&", run)
}

function times(what, n,   all) {
  while (n-- > 0) all = all what
  return all
}

BEGIN {
  days = split(ENVIRON["MARKS"], mark, " ") - 1
  holes = split(ENVIRON["EXCEPT"], hole, " ")
  for (i = 1; i <= days + 1; i++) mark[i] += 0
  for (i = 1; i <= holes; i++) hole[i] += 0
  agent = tolower(ENVIRON["AGENT"])
  asked = split(ENVIRON["PATHS"], address, "\n")
  for (i = 1; i <= asked; i++) {
    if (sub(/\*$/, "", address[i])) start[i] = address[i]
    else exact[address[i]] = i
  }
  long = times("[A-Za-z0-9]", ${KEY_LENGTH}) "[A-Za-z0-9]*"
  mixed = times("[A-Za-z0-9_%+~-]", ${MIXED_KEY_LENGTH}) "[A-Za-z0-9_%+~-]*"
  hex = "[0-9A-Fa-f]"
  uuid = times(hex, 8) "-" times(hex, 4) "-" times(hex, 4) "-" times(hex, 4) "-" times(hex, 12)
  day = 1
}

{ lines++ }

!match($0, /\[[0-3][0-9]\/[A-Z][a-z][a-z]\/[0-9][0-9][0-9][0-9]:[0-2][0-9]:[0-5][0-9]:[0-6][0-9] [+-][0-9][0-9][0-9][0-9]\] "/) { next }

{
  time = substr($0, RSTART, 28)
  rest = substr($0, RSTART + RLENGTH)
  if (time != known) { known = time; at = instant(time) }
  # Apache writes \" for a quote that it was sent, which is not the end of what stands between quotes.
  if (index(rest, "\\")) { gsub(/\\\\/, "%5C", rest); gsub(/\\"/, "%22", rest) }
  if (at < 0 || !match(rest, /" [1-5][0-9][0-9] /)) next
  request = substr(rest, 1, RSTART - 1)
  code = substr(rest, RSTART + 2, 3)
  after = substr(rest, RSTART + 6)
  read++
  if (read == 1 || at < first) first = at
  if (read == 1 || at > last) last = at
  if (at < mark[1] || at >= mark[days + 1]) next
  if (at < mark[day] || at >= mark[day + 1]) { day = 1; while (at >= mark[day + 1]) day++ }
  seen[day]++
  if (agent != "") {
    split(after, field, "\"")
    if (field[4] != "") named++
  }
  for (i = 1; i < holes; i += 2) if (at >= hole[i] && at < hole[i + 1]) next
  if (agent != "" && !index(tolower(field[4]), agent)) next
  codes[code] = 1
  answers[day " " code]++
  if (split(request, word, " ") < 2) next
  path = word[2]
  if (path !~ /^\//) {
    if (!sub(/^[A-Za-z]+:\/\/[^\/?#]*/, "", path)) next
    if (path !~ /^\//) path = "/" path
  }
  sub(/[?#].*/, "", path)
  if (path in exact) found[exact[path] " " day " " code]++
  for (i in start) if (index(path, start[i]) == 1) found[i " " day " " code]++
  if (code == "404") {
    path = plain(path)
    if (!(path in missing)) {
      # A robot that tries all it can asks for each only once. It must not take the room of one that many ask for.
      if (kinds >= ${MOST_APART} && read >= again) {
        again = read + ${MOST_APART}
        for (one in missing) if (missing[one] < 2) { delete missing[one]; kinds--; others++ }
      }
      if (kinds >= ${MOST_APART}) { others++; next }
      kinds++
    }
    missing[path]++
  }
}

END {
  printf "lines %.0f\nread %.0f\n", lines, read
  if (read) printf "first %.0f\nlast %.0f\n", first, last
  if (agent != "") printf "named %.0f\n", named
  for (d = 1; d <= days; d++) {
    printf "day %d %.0f", d, seen[d]
    for (c in codes) if ((d " " c) in answers) printf " %s:%.0f", c, answers[d " " c]
    printf "\n"
  }
  for (i = 1; i <= asked; i++) for (d = 1; d <= days; d++) {
    line = ""
    for (c in codes) if ((i " " d " " c) in found) line = line sprintf(" %s:%.0f", c, found[i " " d " " c])
    if (line != "") printf "path %d %d%s\n", i, d, line
  }
  for (i = 1; i <= ${MAX_OUTSIDE_LOG_MISSING}; i++) {
    most = 0
    for (path in missing) {
      if (missing[path] > most || (missing[path] == most && path < best)) { most = missing[path]; best = path }
    }
    if (!most) break
    printf "missing %.0f %s\n", most, best
    delete missing[best]
  }
  for (path in missing) others += missing[path]
  printf "others %.0f\nend\n", others
}
`;

/** What a count is about, as it was asked for. */
export type Asked = Pick<OutsideLogCount, "from" | "until" | "timeZone" | "except" | "agent" | "paths">;
type Days = Pick<Asked, "from" | "until" | "timeZone">;

const secondsOf = (at: string): number => Date.parse(at) / 1000;
/** As `docker logs` and `date` read it. */
const plainTime = (at: string): string => at.replace(".000Z", "Z");

/** When each of the days that are asked about begins, and when the last one ends, in seconds. */
export function daysOf({ from, until, timeZone }: Days): number[] {
  const end = Date.parse(until);
  const marks: number[] = [];
  for (let at = Date.parse(from); at < end; at = nextDay(at, timeZone)) {
    marks.push(at / 1000);
  }
  return [...marks, end / 1000];
}

/** The step that reads the log, which changes nothing. */
export const countJob = (id: string, asked: Asked, seconds: number): Job => ({
  id,
  step: "logs",
  seconds,
  values: {
    from: plainTime(asked.from),
    until: plainTime(asked.until),
    marks: daysOf(asked).join(" "),
    ...(asked.except.length === 0
      ? {}
      : { except: asked.except.flatMap(({ from, until }) => [from, until].map(secondsOf)).join(" ") }),
    ...(asked.agent === null ? {} : { agent: asked.agent }),
    path: asked.paths,
  },
});

/** What came back of a count. */
export interface Counted {
  /** Whether it was all there: what counts says so in the end. */
  isWhole: boolean;
  /** Null when something in it is missing, or is not what was asked for. */
  numbers: OutsideLogNumbers | null;
  lines: number;
  read: number;
  /** How many of the lines of those days have a name for what came. Null when it was not asked about one. */
  named: number | null;
  /** What is in there besides, such as why `awk` gave up. */
  rest: string[];
}

const ADDRESS = /^\/[!-~]{0,200}$/;
/** How many digits a number has at most: all the lines there can ever be, or a time in this century. */
const NUMBER = /^\d{1,13}$/;
const TIME = /^\d{1,10}$/;
const ANSWER = /^([1-5]\d\d):(\d{1,13})$/;

const time = (seconds: string): string => new Date(Number(seconds) * 1000).toISOString();

function answersIn(words: readonly string[]): OutsideAnswers | null {
  const answers: OutsideAnswers = {};
  for (const word of words) {
    const [, code, count] = ANSWER.exec(word) ?? [];
    if (code === undefined) {
      return null;
    }
    answers[code] = Number(count);
  }
  return answers;
}

/**
 * Reads what {@link COUNTER} printed. It comes from somebody else's server: what is not one of its lines, whole and
 * about what was asked for, is no number here.
 */
export function readCounted(output: string, asked: Asked): Counted {
  const marks = daysOf(asked);
  const days = marks.slice(1).map((end, index) => {
    const begins = (marks[index] ?? end) * 1000;
    return {
      date: dateThere(begins, asked.timeZone),
      from: new Date(begins).toISOString(),
      until: new Date(end * 1000).toISOString(),
      seen: -1,
      answers: {} as OutsideAnswers,
    };
  });
  const paths = asked.paths.map((path) => ({ path, days: days.map((): OutsideAnswers => ({})) }));
  const missing: OutsideLogNumbers["missing"] = [];
  const single = new Map<string, number>();
  const times = new Map<string, string>();
  const rest: string[] = [];
  let isWhole = false;

  const take = (line: string): boolean => {
    const [word = "", ...given] = line.split(" ");
    const [first = "", second = ""] = given;
    switch (word) {
      case "lines":
      case "read":
      case "named":
      case "others":
        if (given.length !== 1 || !NUMBER.test(first)) {
          return false;
        }
        single.set(word, Number(first));
        return true;
      case "first":
      case "last":
        if (given.length !== 1 || !TIME.test(first)) {
          return false;
        }
        times.set(word, time(first));
        return true;
      case "day": {
        const day = NUMBER.test(first) ? days[Number(first) - 1] : undefined;
        const answers = answersIn(given.slice(2));
        if (day === undefined || answers === null || !NUMBER.test(second)) {
          return false;
        }
        Object.assign(day, { seen: Number(second), answers });
        return true;
      }
      case "path": {
        const path = NUMBER.test(first) ? paths[Number(first) - 1] : undefined;
        const index = NUMBER.test(second) ? Number(second) - 1 : -1;
        const answers = answersIn(given.slice(2));
        if (path?.days[index] === undefined || answers === null) {
          return false;
        }
        path.days[index] = answers;
        return true;
      }
      case "missing":
        if (given.length !== 2 || !NUMBER.test(first) || !ADDRESS.test(second)) {
          return false;
        }
        missing.push({ path: second, count: Number(first) });
        return true;
      case "end":
        isWhole = given.length === 0;
        return isWhole;
      default:
        return false;
    }
  };
  for (const line of output.split("\n")) {
    if (line.trim() !== "" && !take(line)) {
      rest.push(line);
    }
  }

  const [lines, read, others] = ["lines", "read", "others"].map((word) => single.get(word));
  const numbers = outsideLogNumbers.safeParse({
    lines,
    read,
    first: times.get("first"),
    last: times.get("last"),
    days,
    paths,
    missing: missing.slice(0, MAX_OUTSIDE_LOG_MISSING),
    others,
  });
  return {
    isWhole,
    numbers: numbers.data ?? null,
    lines: lines ?? 0,
    read: read ?? 0,
    named: single.get("named") ?? null,
    rest,
  };
}
