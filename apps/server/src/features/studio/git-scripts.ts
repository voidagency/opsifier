/**
 * What the Studio's scripts in the agent server's container share. Nothing here imports the rest of
 * the Studio, so that any of its modules can build a script when it loads.
 */

/** The agent server's secret that holds the GitHub token, as OpenHands names it. */
export const GITHUB_SECRET = "GITHUB_TOKEN";

/**
 * For a folder that was there before the panel asked about it, looked at from where every project is and the
 * keys are. Whatever its agent wrote in it is read as it stands: a link, a pipe or a device is as good as
 * absent, and so is a file larger than any of its kind. No git runs in such a folder either: its settings are
 * the agent's too, and can name programs to run. What a git run elsewhere says of it is read up to a size as
 * well (`ran`): a few lines of settings, or a few folders inside each other, can have it print for ever. Whatever
 * `ran` starts goes with the script, which has a time of its own for all it does (`WITHIN`).
 */
export const PLAIN_FILES = `
import re, signal, stat, threading
def held(folder, path, most=1000000):
    at = None
    try:
        at = os.open(folder, os.O_RDONLY | os.O_DIRECTORY)
        *above, name = path.split("/")
        for part in above:
            below = os.open(part, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=at)
            os.close(at)
            at = below
        with open(os.open(name, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=at), "rb") as file:
            plain = stat.S_ISREG(os.fstat(file.fileno()).st_mode)
            text = file.read(most + 1) if plain else b""
            return text.decode("utf-8", "replace") if plain and len(text) <= most else None
    except (OSError, ValueError):
        return None
    finally:
        if at is not None:
            os.close(at)
def ran(command, given=b"", most=1000000, **more):
    # In a group of its own. What git starts goes on without it, and makes a folder again after that was removed.
    child = subprocess.Popen(command, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE, start_new_session=True, **more)
    heard = []
    def give():
        try:
            with child.stdin as into:
                into.write(given)
        except OSError:
            pass
    def hear():
        for part in iter(lambda: child.stderr.read1(65536), b""):
            heard.append(part[:max(0, 100000 - sum(map(len, heard)))])
    hearing = threading.Thread(target=hear, daemon=True)
    hearing.start()
    threading.Thread(target=give, daemon=True).start()
    ended = False
    try:
        said = child.stdout.read(most)
        if len(said) < most:
            child.wait()
            ended = True
    finally:
        if not ended:
            try:
                os.killpg(child.pid, signal.SIGKILL)
            except OSError:
                pass
            child.wait()
    hearing.join(5)
    # One that was stopped for having said enough did nothing wrong.
    return said, b"".join(heard).decode("utf-8", "replace"), child.returncode if len(said) < most else 0
def starved(complaint, code):
    return code < 0 or any(sign in complaint.lower() for sign in ("out of memory", "cannot allocate memory", "died of signal"))
def settings_of(folder):
    listed = ran(["git", "config", "--no-includes", "--file", "-", "--list", "-z"], (held(folder, ".git/config") or "").encode(), cwd="/")[0]
    return [entry.partition("\\n")[::2] for entry in listed.decode("utf-8", "replace").split("\\0") if entry] if len(listed) < 1000000 else []
def origin_of(settings):
    return next((value.strip() for name, value in settings if name == "remote.origin.url"), "")
def branch_of(folder):
    named = re.fullmatch("ref: refs/heads/([^\\x00-\\x20\\x7f]{1,250})", (held(folder, ".git/HEAD", 1000) or "").strip())
    return named[1] if named else "HEAD"
def commit_of(folder):
    branch = branch_of(folder)
    commit = (held(folder, ".git/HEAD", 1000) or "").strip()
    if branch != "HEAD":
        name = "refs/heads/" + branch
        if any(part in ("", ".", "..") for part in name.split("/")):
            return None
        commit = (held(folder, ".git/" + name) or "").strip()
        if not commit:
            packed = re.search("^([0-9a-f]{40,64}) " + re.escape(name) + "$", held(folder, ".git/packed-refs", 10000000) or "", re.M)
            commit = packed[1] if packed else ""
    return commit if re.fullmatch("[0-9a-f]{40}|[0-9a-f]{64}", commit) else None
def objects_of(folder):
    own = os.path.join(os.path.realpath(folder), ".git", "objects")
    lent = os.path.join(own, "info", "alternates")
    return own if os.path.realpath(own) == own and not os.path.lexists(lent) else None
`;

/**
 * The time a script has for all it does, a little less than the panel waits for it: nobody reads what it says
 * later, and it would go on next to the keys. What `ran` was waiting for then goes as well.
 */
export const WITHIN = (seconds: number, gaveUp: string): string => `
import signal
signal.signal(signal.SIGALRM, lambda *_: ${gaveUp})
signal.alarm(${seconds})
`;

/**
 * The start of a script the Studio runs in the agent server's container, with its request on standard
 * input. It takes the token the panel hands it there, a Studio key, with the user name its host expects,
 * or else reads the agent server's key and with it the GitHub token the agent server keeps as a secret,
 * and sets up a credential helper that reads both from the environment: the token is never written,
 * printed or sent back. A request marked `relay` gets no token at all: its git goes through the panel,
 * as the container's own settings say. Nor does one for another host than GitHub that brings none: the
 * agent server's is GitHub's. `done` prints the script's verdict after `prefix`, which the panel looks for. One
 * that has so many `seconds` says it is late once they are over.
 */
export const scriptPrelude = (prefix: string, seconds?: number): string => `
import json, os, signal, subprocess, sys, urllib.error, urllib.request
request = json.load(sys.stdin)
def done(result):
    # The only one it gives: what it tidies up after may take longer than it had.
    signal.alarm(0)
    print(${JSON.stringify(prefix)} + json.dumps(result), flush=True)
    sys.exit(0)
${seconds === undefined ? "" : WITHIN(seconds, 'done({"ok": False, "code": "late"})')}
key = os.environ.get("SESSION_API_KEY") or os.environ.get("OH_SESSION_API_KEYS_0")
if not key and request.get("keyFile"):
    try:
        with open(request["keyFile"]) as handle:
            key = handle.read().strip()
    except OSError:
        key = None
token = request.get("token") or ""
headers = {"X-Session-API-Key": key} if key else {}
elsewhere = request.get("host") or ""
if not token and not elsewhere and not request.get("relay"):
    try:
        secret = urllib.request.Request(request["agentUrl"] + "/api/settings/secrets/" + request["secret"], headers=headers)
        with urllib.request.urlopen(secret, timeout=20) as answer:
            token = answer.read().decode().strip()
        if token.startswith('"'):
            token = json.loads(token)
    except urllib.error.HTTPError as error:
        if error.code in (401, 403):
            done({"ok": False, "code": "refused"})
    except Exception:
        done({"ok": False, "code": "unreachable"})
helper = '!f() { test "$1" = get && echo username=x-access-token && echo "password=$GITHUB_TOKEN"; }; f'
env = dict(os.environ, GIT_TERMINAL_PROMPT="0", GITHUB_TOKEN=token)
if elsewhere:
    helper = '!f() { test "$1" = get && test -n "$STUDIO_GIT_TOKEN" && echo "username=$STUDIO_GIT_USER" && echo "password=$STUDIO_GIT_TOKEN"; }; f'
    env = dict(os.environ, GIT_TERMINAL_PROMPT="0", STUDIO_GIT_USER=request.get("username") or "", STUDIO_GIT_TOKEN=token)
def clean(text):
    text = text.strip().splitlines()[-1] if text.strip() else ""
    return text.replace(token, "***")[:300] if token else text[:300]
`;
