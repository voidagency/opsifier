#!/usr/bin/env bash
# Installs Opsifier on a Linux server, or brings an existing install back in shape.
#
#   curl -fsSL https://raw.githubusercontent.com/voidagency/opsifier/main/scripts/install.sh | sudo bash
#
# Options:
#   --version <tag>         Install this release instead of the latest one.
#   --image <ref>           Install this image reference instead of the official one.
#   --advertise-addr <ip>   The address Swarm advertises. Worked out from the default route otherwise.
#   --server-ip <ip>        The address people reach this server on, when it differs, as behind NAT.
#   --force                 Passed on to the setup command: replace what is in the way, such as a
#                           service named opsifier that setup did not create. Off by default.
#   --clean-up              Do not install. Show what an install that stopped partway made, and what
#                           stays because it was not that install's to remove. Changes nothing.
#   --yes                   With --clean-up, remove what it lists. Docker itself and the panel's
#                           image stay, since an interrupted install may not be the only thing using them.
#   --restore               Put a server backup back first, then install: the panel comes back with
#                           its accounts, projects and data. Reads RESTIC_REPOSITORY, RESTIC_PASSWORD
#                           (the recovery key) and, for an S3-compatible destination, AWS_ACCESS_KEY_ID,
#                           AWS_SECRET_ACCESS_KEY and AWS_DEFAULT_REGION. With --force, a panel already
#                           here is moved aside for it.
#   --snapshot <id>         With --restore, which backup. The latest otherwise.
#   --join <address>        Make this server a node of another panel, which gives the whole command under
#                           Settings, Nodes. This server then has no interface of its own, and its SSH lets
#                           that panel's key reach Opsifier here, and nothing else.
#   --leave                 Make a node a panel of its own again: that panel's key and the accounts it gave
#                           go, and what runs on this server stays.
#
# Running it again changes nothing that is already right, and never updates Docker or the panel.
set -euo pipefail

readonly OFFICIAL_IMAGE="ghcr.io/voidagency/opsifier"
readonly DATA_DIR="/var/lib/opsifier"
# A server sold as 2 GB reports a little less, so the limit sits just under it.
readonly MIN_MEMORY_MB=1800
readonly MIN_DOCKER_MAJOR=26
readonly SUPPORTED_DISTROS="Ubuntu and Debian"
# What SELinux calls the files containers may use, whichever container it is.
readonly CONTAINER_FILES="container_file_t"
# On a node: the account its panel's key signs in to, the folder of the one socket that key opens, and
# what holds the account to that in this server's own SSH settings.
readonly LINK_USER="opsifier-link"
readonly LINK_DIR="/var/lib/opsifier-link"
readonly LINK_SSHD_FILE="/etc/ssh/sshd_config.d/00-opsifier-link.conf"

image=""
version="latest"
advertise_addr=""
server_ip=""
force=false
clean_up=false
yes=false
restore=false
snapshot=""
join=""
leave=false
pulled=false

say() { printf '%s\n' "$*"; }
warn() { printf 'warning: %s\n' "$*" >&2; }
die() {
  printf 'error: %s\n' "$*" >&2
  exit 1
}

# Runs a download, and runs it again if it fails: one hiccup of the network is no reason to stop there.
download() {
  local wait
  for wait in 3 10; do
    "$@" && return 0
    warn "That download failed. Trying again in ${wait} seconds."
    sleep "$wait"
  done
  "$@"
}

parse_args() {
  while [ "$#" -gt 0 ]; do
    case "$1" in
      --version) version="${2:?--version needs a value}"; shift 2 ;;
      --image) image="${2:?--image needs a value}"; shift 2 ;;
      --advertise-addr) advertise_addr="${2:?--advertise-addr needs a value}"; shift 2 ;;
      --server-ip) server_ip="${2:?--server-ip needs a value}"; shift 2 ;;
      --force) force=true; shift ;;
      --clean-up) clean_up=true; shift ;;
      --yes) yes=true; shift ;;
      --restore) restore=true; shift ;;
      --snapshot) snapshot="${2:?--snapshot needs a value}"; shift 2 ;;
      --join) join="${2:?--join needs a value}"; shift 2 ;;
      --leave) leave=true; shift ;;
      -h | --help)
        sed -n '2,29p' "${BASH_SOURCE[0]:-/dev/null}" | sed 's/^# \{0,1\}//'
        exit 0
        ;;
      *) die "Unknown option: $1" ;;
    esac
  done
  if [ -n "$snapshot" ] && [ "$restore" = false ]; then
    die "--snapshot goes with --restore."
  fi
  if [ -n "$join" ] && { [ "$leave" = true ] || [ "$restore" = true ] || [ "$clean_up" = true ]; }; then
    die "--join does not go with --leave, --restore or --clean-up."
  fi
  if [ "$clean_up" = true ] && [ -z "$image" ] && [ "$version" = "latest" ]; then
    # The image the interrupted install ran from, so it is that install's own command that undoes it.
    image="$(sed -n 's/.*"image": *"\([^"]*\)".*/\1/p' "${DATA_DIR}/setup-state.json" 2>/dev/null | head -n 1 || true)"
  fi
  if [ -z "$image" ]; then
    image="${OFFICIAL_IMAGE}:${version}"
  fi
}

check_root() {
  [ "$(id -u)" -eq 0 ] || die "Run this as root, for example with sudo."
}

check_os() {
  [ "$(uname -s)" = "Linux" ] || die "Opsifier installs on Linux, and this is $(uname -s)."
  case "$(uname -m)" in
    x86_64 | aarch64 | arm64) ;;
    *) die "Unsupported processor: $(uname -m). Opsifier runs on x86_64 and arm64." ;;
  esac
  [ -r /etc/os-release ] || die "Could not read /etc/os-release to tell which Linux this is."
  # shellcheck disable=SC1091
  . /etc/os-release
  os_id="${ID:-}"
  os_codename="${VERSION_CODENAME:-}"
  say "Operating system: ${PRETTY_NAME:-$os_id}"
}

check_memory() {
  local memory_mb
  memory_mb="$(awk '/^MemTotal:/ { print int($2 / 1024) }' /proc/meminfo)"
  [ "${memory_mb:-0}" -ge "$MIN_MEMORY_MB" ] ||
    die "This server has ${memory_mb:-an unknown amount of} MB of memory, and Opsifier needs 2 GB."
  say "Memory: ${memory_mb} MB"
}

# True when something is listening on this TCP port on any address.
port_in_use() {
  local port="$1"
  if command -v ss >/dev/null 2>&1; then
    [ -n "$(ss -H -ltn "sport = :${port}" 2>/dev/null)" ]
  elif command -v netstat >/dev/null 2>&1; then
    netstat -ltn 2>/dev/null | awk -v port=":${port}" '$4 ~ port "$" { found = 1 } END { exit !found }'
  else
    (exec 3<>"/dev/tcp/127.0.0.1/${port}") 2>/dev/null
  fi
}

# True when a service of this name exists and was created by setup, so its ports are expected.
is_our_service() {
  command -v docker >/dev/null 2>&1 &&
    [ "$(docker service inspect "$1" --format '{{index .Spec.Labels "opsifier.managed"}}' 2>/dev/null)" = "true" ]
}

# True when Opsifier here is the engine of a node, not a panel.
is_node() {
  local env
  is_our_service opsifier &&
    env="$(docker service inspect opsifier --format '{{json .Spec.TaskTemplate.ContainerSpec.Env}}')" &&
    [[ "$env" == *OPSIFIER_LINK_SOCKET=* ]]
}

# True when a container of this name exists and was created by setup: the proxy runs as one.
is_our_container() {
  command -v docker >/dev/null 2>&1 &&
    [ "$(docker container inspect "$1" --format '{{index .Config.Labels "opsifier.managed"}}' 2>/dev/null)" = "true" ]
}

check_ports() {
  local ports=()
  is_our_container opsifier-traefik || is_our_service opsifier-traefik || ports+=(80 443)
  # A node has no interface to open, so it leaves the panel's port alone.
  [ -n "$join" ] || is_our_service opsifier || ports+=(3000)
  if [ "${#ports[@]}" -eq 0 ]; then
    say "Ports: already in use by Opsifier"
    return
  fi
  local port busy=()
  for port in "${ports[@]}"; do
    if port_in_use "$port"; then
      busy+=("$port")
    fi
  done
  [ "${#busy[@]}" -eq 0 ] || die "Port ${busy[*]} is already in use. Free it, then run this again."
  say "Ports: ${ports[*]} are free"
}

docker_works() {
  docker version --format '{{.Server.Version}}' >/dev/null 2>&1
}

wait_for_docker() {
  local attempt
  for attempt in $(seq 1 30); do
    docker_works && return 0
    sleep 1
    : "$attempt"
  done
  return 1
}

# Docker's own instructions for Debian and Ubuntu, nothing else: the distribution's packages lag behind.
install_docker() {
  case "$os_id" in
    ubuntu | debian) ;;
    *) die "Docker is not installed, and this script can only install it on ${SUPPORTED_DISTROS}. Install Docker, then run this again." ;;
  esac
  [ -n "$os_codename" ] || die "Could not tell which release of ${os_id} this is."

  say "Installing Docker from the official repository"
  export DEBIAN_FRONTEND=noninteractive
  apt-get update -qq
  apt-get install -y -qq ca-certificates curl
  install -m 0755 -d /etc/apt/keyrings
  download curl -fsSL "https://download.docker.com/linux/${os_id}/gpg" -o /etc/apt/keyrings/docker.asc
  chmod a+r /etc/apt/keyrings/docker.asc
  printf 'deb [arch=%s signed-by=/etc/apt/keyrings/docker.asc] https://download.docker.com/linux/%s %s stable\n' \
    "$(dpkg --print-architecture)" "$os_id" "$os_codename" >/etc/apt/sources.list.d/docker.list
  apt-get update -qq
  apt-get install -y -qq docker-ce docker-ce-cli containerd.io docker-buildx-plugin docker-compose-plugin
  systemctl enable --now docker >/dev/null 2>&1 || true
}

ensure_docker() {
  if ! command -v docker >/dev/null 2>&1; then
    install_docker
  fi
  if ! docker_works; then
    systemctl start docker >/dev/null 2>&1 || true
    wait_for_docker || die "Docker is installed but does not answer. See: journalctl -u docker"
  fi

  local server_version major
  server_version="$(docker version --format '{{.Server.Version}}')"
  major="${server_version%%.*}"
  # An upgrade is the owner's decision: this only says so, before anything has changed.
  [ "${major:-0}" -ge "$MIN_DOCKER_MAJOR" ] ||
    die "Docker ${server_version} is too old. Opsifier needs ${MIN_DOCKER_MAJOR} or later: upgrade Docker, then run this again."
  say "Docker: ${server_version}"
  check_live_restore
}

# Swarm does not start on a Docker that keeps its containers through its own restarts. That setting is its
# owner's to change, so this only says so, before anything is downloaded or made.
check_live_restore() {
  [ "$(docker info --format '{{.LiveRestoreEnabled}}' 2>/dev/null)" != "true" ] ||
    die "Docker's live-restore option is on, and Swarm, which Opsifier runs everything with, does not work with it. Nothing has been changed. Set \"live-restore\" to false in /etc/docker/daemon.json, run 'systemctl reload docker', which stops no container, then run this again."
}

# True when Docker confines its containers with SELinux, an option of its own that is off by default.
docker_confines() {
  local options
  options="$(docker info --format '{{json .SecurityOptions}}' 2>/dev/null)" || return 1
  [[ "$options" == *name=selinux* ]]
}

# A confined container only uses files that carry the containers' label, and several of them use this folder:
# the proxy, the services with a file or a folder of their own, the scans. The rule goes into the server's own
# SELinux policy, so that the label is still there after the whole system is labelled again.
label_data_dir() {
  docker_confines || return 0
  local rule="${DATA_DIR}(/.*)?"
  say "SELinux: labelling ${DATA_DIR} for containers"
  if command -v semanage >/dev/null 2>&1 && command -v restorecon >/dev/null 2>&1; then
    semanage fcontext -a -t "$CONTAINER_FILES" "$rule" 2>/dev/null ||
      semanage fcontext -m -t "$CONTAINER_FILES" "$rule" ||
      die "SELinux did not take a rule for ${DATA_DIR}, so nothing was installed."
    restorecon -RF "$DATA_DIR" || die "SELinux could not label ${DATA_DIR}, so nothing was installed."
  else
    chcon -R -t "$CONTAINER_FILES" "$DATA_DIR" ||
      die "SELinux could not label ${DATA_DIR}, so nothing was installed."
    warn "semanage is missing, so labelling the whole system again would take the label off ${DATA_DIR}. Install policycoreutils-python-utils, then run this again."
  fi
}

# The address Swarm should advertise: the one this server would use to reach the outside world.
# Asking the routing table sends nothing anywhere.
detect_advertise_addr() {
  [ -z "$advertise_addr" ] || return 0
  # Swarm keeps the address it already has.
  [ "$(docker info --format '{{.Swarm.LocalNodeState}}' 2>/dev/null)" != "active" ] || return 0
  advertise_addr="$( (ip -4 route get 1.1.1.1 2>/dev/null || true) | sed -n 's/.*src \([0-9.]*\).*/\1/p' | head -n 1)"
}

pull_image() {
  [ "$pulled" = false ] || return 0
  say "Downloading ${image}"
  download docker pull "$image"
  pulled=true
  mkdir -p "$DATA_DIR"
  chmod 700 "$DATA_DIR"
  label_data_dir
}

# Puts the backup back before setup starts the panel on it. The keys reach the container through its
# environment, by name, so that they never show on a command line.
run_restore() {
  [ -n "${RESTIC_REPOSITORY:-}" ] ||
    die "Set RESTIC_REPOSITORY to the repository shown under Settings, Server, Server backup."
  [ -n "${RESTIC_PASSWORD:-}${RESTIC_PASSWORD_FILE:-}" ] ||
    die "Set RESTIC_PASSWORD to the recovery key the panel showed when the backup was set up."
  local args=(restore-backup)
  [ -z "$snapshot" ] || args+=(--snapshot "$snapshot")
  [ "$force" = false ] || args+=(--force)
  local env_args=() mounts=() name
  for name in RESTIC_REPOSITORY RESTIC_PASSWORD AWS_ACCESS_KEY_ID AWS_SECRET_ACCESS_KEY AWS_SESSION_TOKEN AWS_DEFAULT_REGION; do
    [ -z "${!name:-}" ] || env_args+=(-e "$name")
  done
  if [ -n "${RESTIC_PASSWORD_FILE:-}" ]; then
    [ -r "$RESTIC_PASSWORD_FILE" ] || die "Cannot read RESTIC_PASSWORD_FILE: ${RESTIC_PASSWORD_FILE}"
    mounts+=(-v "${RESTIC_PASSWORD_FILE}:/run/opsifier-recovery-key:ro")
    env_args+=(-e RESTIC_PASSWORD_FILE=/run/opsifier-recovery-key)
  fi
  # A repository on this server's own disk, outside the data directory, has to be seen from inside.
  case "$RESTIC_REPOSITORY" in
    "$DATA_DIR"/*) ;;
    /*) mounts+=(-v "${RESTIC_REPOSITORY}:${RESTIC_REPOSITORY}") ;;
  esac

  pull_image
  docker run --rm --network host --security-opt label=disable \
    -v /var/run/docker.sock:/var/run/docker.sock \
    -v "${DATA_DIR}:${DATA_DIR}" \
    ${mounts[@]+"${mounts[@]}"} \
    ${env_args[@]+"${env_args[@]}"} \
    "$image" "${args[@]}" || die "The backup could not be put back, so nothing was installed."
}

run_setup() {
  local args=(setup --image "$image")
  [ -z "$advertise_addr" ] || args+=(--advertise-addr "$advertise_addr")
  [ -z "$server_ip" ] || args+=(--server-ip "$server_ip")
  [ "$force" = false ] || args+=(--force)
  local env_args=()
  [ -z "${OPSIFIER_NAMES_URL:-}" ] || env_args+=(-e "OPSIFIER_NAMES_URL=${OPSIFIER_NAMES_URL}")

  pull_image

  # Host networking so that setup can see which ports are really free on this server.
  docker run --rm --network host --security-opt label=disable \
    -v /var/run/docker.sock:/var/run/docker.sock \
    -v "${DATA_DIR}:${DATA_DIR}" \
    ${env_args[@]+"${env_args[@]}"} \
    "$image" "${args[@]}" || {
    warn "If this stopped partway, running this script again carries on, and --clean-up removes what it made."
    exit 1
  }
}

find_sshd() {
  command -v sshd 2>/dev/null || { [ -x /usr/sbin/sshd ] && echo /usr/sbin/sshd; }
}

# Before anything is installed: that this server can be reached at all, and that the command still works.
# What it answers is not signed, so it only ever decides whether to go on.
check_join() {
  [ -n "$(find_sshd)" ] ||
    die "This server has no SSH server, which is how its panel reaches it. Install openssh-server, then run this again."
  local panel id answer status
  panel="${join%%/join/*}"
  id="${join#*/join/}"
  id="${id%%#*}"
  case "$join" in
    http*://*/join/*'#'*) ;;
    *) die "This is not an address a panel gives after --join. Copy the whole command again." ;;
  esac
  answer="$(curl -sSLk --max-time 20 -w '\n%{http_code}' "${panel}/api/v1/node-join/${id}")" ||
    die "Could not reach the panel at ${panel} from this server."
  status="$(printf '%s\n' "$answer" | tail -n 1)"
  if [ "$status" != 200 ]; then
    answer="$(printf '%s\n' "$answer" | sed -n 's/.*"message":"\([^"]*\)".*/\1/p' | head -n 1)"
    die "${answer:-The panel at ${panel} answered ${status}.}"
  fi
  say "Panel: ${panel} is waiting for this server as $(printf '%s\n' "$answer" | sed -n 's/.*"node":"\([^"]*\)".*/\1/p' | head -n 1)"
}

reload_sshd() {
  # One that only starts with the next connection reads its settings then.
  systemctl reload ssh >/dev/null 2>&1 || systemctl reload sshd >/dev/null 2>&1 ||
    { [ -r /run/sshd.pid ] && kill -HUP "$(cat /run/sshd.pid)"; } || true
}

# The account the panel's key signs in to: no password, no shell, not in the docker group. It owns nothing,
# and its folder lets it read that key's line and open the socket of the engine.
make_link_account() {
  if ! id -u "$LINK_USER" >/dev/null 2>&1; then
    useradd --system --user-group --no-create-home --home-dir "$LINK_DIR" --shell /usr/sbin/nologin "$LINK_USER"
    # No password matches this, and yet the account is not "locked", which keeps keys out too without PAM.
    usermod -p '*' "$LINK_USER"
  fi
  # What is made in the folder belongs to the account's group: the engine's socket, first of all.
  install -d -o root -g "$LINK_USER" -m 2750 "$LINK_DIR"
  install -d -o root -g "$LINK_USER" -m 0750 "${LINK_DIR}/.ssh"
}

# The key's own line already refuses everything but that socket. This holds the account to it whatever the
# key says, and lets it in where the rest of the server's settings would not. It is about no other account.
limit_link_account() {
  local sshd problem settings
  sshd="$(find_sshd)"
  mkdir -p /etc/ssh/sshd_config.d /run/sshd
  problem="$("$sshd" -t 2>&1)" || die "This server's SSH settings have a problem of their own: ${problem}"
  cat >"$LINK_SSHD_FILE" <<SSHD
# Written by Opsifier's install.sh. The panel that manages this server signs in as ${LINK_USER}, to reach
# Opsifier here and nothing else. install.sh --leave takes this file away.
Match User ${LINK_USER}
  AllowUsers ${LINK_USER}
  AllowGroups ${LINK_USER}
  AuthorizedKeysFile ${LINK_DIR}/.ssh/authorized_keys
  AuthenticationMethods publickey
  AllowTcpForwarding local
  AllowStreamLocalForwarding local
  AllowAgentForwarding no
  X11Forwarding no
  PermitTTY no
SSHD
  chmod 644 "$LINK_SSHD_FILE"
  if ! problem="$("$sshd" -t 2>&1)"; then
    rm -f "$LINK_SSHD_FILE"
    die "This server's SSH does not take the settings of the panel's account: ${problem}"
  fi
  # Read whole before it is searched: a search that stops at the first match would cut sshd off, which
  # counts as a failure here.
  settings="$("$sshd" -T -C "user=${LINK_USER},host=panel,addr=192.0.2.1" 2>/dev/null)" || true
  if ! grep -qix "authorizedkeysfile ${LINK_DIR}/.ssh/authorized_keys" <<<"$settings"; then
    rm -f "$LINK_SSHD_FILE"
    die "This server's SSH does not read /etc/ssh/sshd_config.d. Add 'Include /etc/ssh/sshd_config.d/*.conf' at the top of /etc/ssh/sshd_config, then run this again."
  fi
  reload_sshd
  say "SSH: the account ${LINK_USER} can reach Opsifier here and nothing else (${LINK_SSHD_FILE})"
}

# What the panel's account runs here: its SSH sessions, and what the system starts along with one. Accounts
# have the same numbers inside containers, where this one's may well be a database's. Those have a root
# folder of their own, which is how they are told apart.
link_processes() {
  local uid owner dir
  uid="$(id -u "$LINK_USER" 2>/dev/null)" || return 0
  while read -r owner dir; do
    if [ "$owner" = "$uid" ] && [ "${dir}/root" -ef / ]; then
      say "${dir#/proc/}"
    fi
  done < <(stat -c '%u %n' /proc/[0-9]* 2>/dev/null)
}

# Nobody signs in to the panel's account any more, and nobody stays in it: a session that is open goes on
# without its key, and keeps the account from being removed.
close_link_account() {
  local attempt pids signal=TERM
  rm -f "${LINK_DIR}/.ssh/authorized_keys"
  if [ -f "$LINK_SSHD_FILE" ]; then
    rm -f "$LINK_SSHD_FILE"
    reload_sshd
  fi
  for attempt in {1..20}; do
    pids="$(link_processes)"
    [ -n "$pids" ] || return 0
    [ "$attempt" -le 10 ] || signal=KILL
    # One word for each process.
    # shellcheck disable=SC2086
    kill -s "$signal" $pids 2>/dev/null || true
    sleep 0.5
  done
}

remove_link_account() {
  local problem
  close_link_account
  rm -f "${LINK_DIR}/api.sock"
  rmdir "${LINK_DIR}/.ssh" "$LINK_DIR" 2>/dev/null || true
  if id -u "$LINK_USER" >/dev/null 2>&1 && ! problem="$(userdel "$LINK_USER" 2>&1)"; then
    warn "The account ${LINK_USER} opens nothing any more, and could not be removed: ${problem}. To remove it: userdel ${LINK_USER}"
  fi
}

# What the panel recognizes this server by: its SSH identities, as "type key".
host_keys() {
  local file
  "$(find_sshd)" -T 2>/dev/null | sed -n 's/^hostkey //p' | while read -r file; do
    if [ -r "${file}.pub" ]; then
      awk 'NF >= 2 { print $1 " " $2 }' "${file}.pub"
    elif [ -r "$file" ]; then
      ssh-keygen -y -f "$file" 2>/dev/null | awk '{ print $1 " " $2 }'
    fi
  done
}

# This server's addresses, for a panel that can't use the one our request comes from. Those of Docker's own
# networks are left out: every server has the same ones.
own_addresses() {
  ip -o addr show scope global 2>/dev/null |
    awk '$2 !~ /^(docker|br-|veth|vxlan)/ { sub(/\/.*/, "", $4); print $4 }' | head -n 8
}

run_join() {
  local port keys line args=(join --image "$image")
  # Whatever stops this, a server that did not become a node keeps nothing of what was made for one.
  trap 'is_node || remove_link_account' EXIT
  make_link_account
  limit_link_account
  port="$("$(find_sshd)" -T 2>/dev/null | sed -n 's/^port //p' | head -n 1)"
  port_in_use "${port:-22}" || warn "Nothing listens on port ${port:-22}, where the panel will look for SSH."
  args+=(--ssh-port "${port:-22}")
  keys="$(host_keys)"
  [ -n "$keys" ] || die "Could not read the public identities of this server's SSH."
  while read -r line; do args+=(--host-key "$line"); done <<<"$keys"
  while read -r line; do [ -z "$line" ] || args+=(--address "$line"); done <<<"$(own_addresses)"
  [ -z "$advertise_addr" ] || args+=(--advertise-addr "$advertise_addr")
  [ -z "$server_ip" ] || args+=(--server-ip "$server_ip")
  [ "$force" = false ] || args+=(--force)
  local env_args=()
  [ -z "${OPSIFIER_NAMES_URL:-}" ] || env_args+=(-e "OPSIFIER_NAMES_URL=${OPSIFIER_NAMES_URL}")

  pull_image
  # The address holds the one-time code, so it goes in by name and never shows on a command line of ours.
  export OPSIFIER_JOIN="$join"
  docker run --rm --network host --security-opt label=disable \
    -v /var/run/docker.sock:/var/run/docker.sock \
    -v "${DATA_DIR}:${DATA_DIR}" \
    -v "${LINK_DIR}:${LINK_DIR}" \
    -e OPSIFIER_JOIN \
    ${env_args[@]+"${env_args[@]}"} \
    "$image" "${args[@]}"
  trap - EXIT
}

# Undoes --join, and keeps everything that runs here. The image is the one already running: this is not
# an update.
run_leave() {
  { command -v docker >/dev/null 2>&1 && docker_works; } || die "Docker does not answer."
  is_our_service opsifier || die "Opsifier is not installed on this server."
  is_node || die "This server is not a node: it already is a panel of its own."
  image="$(docker service inspect opsifier --format '{{.Spec.TaskTemplate.ContainerSpec.Image}}')"
  # First of all, so that nobody gets in while the rest goes on.
  close_link_account
  docker run --rm --network host --security-opt label=disable \
    -v /var/run/docker.sock:/var/run/docker.sock \
    -v "${DATA_DIR}:${DATA_DIR}" \
    "$image" leave --image "$image"
  # The engine needed this folder until it stopped being a node's.
  remove_link_account
}

# Undoes an install that stopped partway. The image's own command knows exactly what that install made.
run_clean_up() {
  [ -d "$DATA_DIR" ] || die "There is no record of an install on this server."
  { command -v docker >/dev/null 2>&1 && docker_works; } ||
    die "Docker does not answer, so what an earlier install made cannot be checked."
  local args=(clean-setup)
  [ "$yes" = false ] || args+=(--yes)
  docker run --rm --network host --security-opt label=disable \
    -v /var/run/docker.sock:/var/run/docker.sock \
    -v "${DATA_DIR}:${DATA_DIR}" \
    "$image" "${args[@]}"
  if [ "$yes" = true ]; then
    # Only goes if nothing is left in it, so it can never take anything that stayed.
    if rmdir "$DATA_DIR" 2>/dev/null && command -v semanage >/dev/null 2>&1; then
      semanage fcontext -d "${DATA_DIR}(/.*)?" >/dev/null 2>&1 || true
    fi
    # What --join prepared, on a server that did not become a node in the end.
    is_our_service opsifier || remove_link_account
  fi
}

main() {
  parse_args "$@"
  check_root
  check_os
  if [ "$clean_up" = true ]; then
    run_clean_up
    return
  fi
  if [ "$leave" = true ]; then
    run_leave
    return
  fi
  [ -z "$join" ] || check_join
  check_memory
  check_ports
  ensure_docker
  detect_advertise_addr
  if [ -n "$join" ]; then
    run_join
    return
  fi
  [ "$restore" = false ] || run_restore
  run_setup
}

# Everything is inside functions, so a download cut off midway cannot run half a script.
main "$@"
