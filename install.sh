#!/bin/sh
# Install Threebot:  curl -fsSL https://threebot.dev/install.sh | sh
# Nightly channel:   curl -fsSL https://threebot.dev/install.sh | sh -s -- --nightly
#
# Downloads a release from GitHub, checks it against the release's SHA256SUMS, and installs it in
# $THREEBOT_HOME/runtime/versions/<version>, with `current` pointing at it, like T3 Code's installer.
# Without Node.js 22.18+ on the machine, it fetches Node's official build into
# $THREEBOT_HOME/runtime/node (checked against Node's SHASUMS256.txt; no sudo, system Node untouched).
# Then it puts `threebot` on your PATH and runs `threebot up`, which installs T3 Code if needed,
# starts Threebot in the background and opens it.
#
# Options: --no-up (install only), --no-path (leave shell startup files alone), --nightly, --stable.
# Settings (environment variables):
#   THREEBOT_VERSION           exact version to install (default: newest release)
#   THREEBOT_CHANNEL           release channel: stable or nightly (default: stable; preview aliases nightly)
#   THREEBOT_HOME              data and installs (default: ~/.threebot)
#   THREEBOT_INSTALL_BIN_DIR   where the `threebot` command goes (default: ~/.local/bin)
#   THREEBOT_RELEASE_BASE_URL  download mirror; files are read from <base>/v<version>/
#   THREEBOT_NODE_VERSION      Node.js to fetch when the system has none new enough (default below)
#   THREEBOT_NODE_BASE_URL     Node.js mirror; files are read from <base>/v<version>/
#   THREEBOT_NO_UP=1           install only; CI=true and running without a terminal imply it
#   THREEBOT_UP=1              run `threebot up` even without a terminal
#   THREEBOT_NO_PATH=1         don't edit shell startup files
set -eu

REPO="swk-tools/threebot"
HOME_DIR="${THREEBOT_HOME:-$HOME/.threebot}"
BIN_DIR="${THREEBOT_INSTALL_BIN_DIR:-$HOME/.local/bin}"
BASE_URL="${THREEBOT_RELEASE_BASE_URL:-https://github.com/$REPO/releases/download}"
# The Node.js the Windows bundle ships too.
NODE_VERSION="${THREEBOT_NODE_VERSION:-24.22.3}"
NODE_VERSION="${NODE_VERSION#v}"
NODE_BASE_URL="${THREEBOT_NODE_BASE_URL:-https://nodejs.org/dist}"

say() { printf '%s\n' "$*"; }
die() { printf 'threebot install: %s\n' "$*" >&2; exit 1; }
truthy() { case "${1:-}" in ''|0|false|FALSE|False|no|NO) return 1 ;; *) return 0 ;; esac; }

NO_UP=""
NO_PATH=""
if truthy "${THREEBOT_NO_UP:-}" || truthy "${CI:-}"; then NO_UP=1; fi
# A script or image build (no terminal to show progress in) installs only, unless THREEBOT_UP=1.
if [ -z "$NO_UP" ] && ! truthy "${THREEBOT_UP:-}" && ! [ -t 1 ] && ! [ -t 2 ]; then NO_UP=1; fi
if truthy "${THREEBOT_NO_PATH:-}"; then NO_PATH=1; fi

CHANNEL="${THREEBOT_CHANNEL:-stable}"
while [ "$#" -gt 0 ]; do
  case "$1" in
    --no-up)
      NO_UP=1
      ;;
    --no-path)
      NO_PATH=1
      ;;
    --nightly|--preview)
      CHANNEL="nightly"
      ;;
    --stable)
      CHANNEL="stable"
      ;;
    --channel)
      [ "$#" -ge 2 ] || die "--channel requires stable or nightly"
      shift
      CHANNEL="$1"
      ;;
    --channel=*)
      CHANNEL="${1#--channel=}"
      ;;
    --help|-h)
      say "Usage: install.sh [--nightly | --stable | --channel <stable|nightly>] [--no-up] [--no-path]"
      exit 0
      ;;
    *)
      die "unknown option: $1"
      ;;
  esac
  shift
done
case "$CHANNEL" in
  stable) CHANNEL="stable" ;;
  nightly|preview) CHANNEL="nightly" ;;
  *) die "unknown channel: $CHANNEL (expected stable or nightly)" ;;
esac

fetch() { # fetch <url> <file>
  if command -v curl >/dev/null 2>&1; then curl -fsSL --retry 3 -o "$2" "$1"
  elif command -v wget >/dev/null 2>&1; then wget -q -O "$2" "$1"
  else die "needs curl or wget"; fi
}
sha256() {
  if command -v sha256sum >/dev/null 2>&1; then sha256sum "$1" | cut -d' ' -f1
  elif command -v shasum >/dev/null 2>&1; then shasum -a 256 "$1" | cut -d' ' -f1
  else die "needs sha256sum or shasum"; fi
}

command -v tar >/dev/null 2>&1 || die "needs tar"

TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT INT TERM

# Threebot runs on Node 22.18+ next to T3 Code. Use the system's when it's new enough (with npm);
# otherwise fetch Node's official build into $HOME_DIR/runtime/node, just for Threebot.
node_ok() { # node_ok <node>: true for 22.18 or newer; never fails the script when <node> is missing
  v="$("$1" --version 2>/dev/null)" || return 1
  v="${v#v}"; major="${v%%.*}"; rest="${v#*.}"; minor="${rest%%.*}"
  case "$major" in ''|*[!0-9]*) return 1 ;; esac
  case "$minor" in ''|*[!0-9]*) return 1 ;; esac
  [ "$major" -gt 22 ] || { [ "$major" -eq 22 ] && [ "$minor" -ge 18 ]; }
}
NODE=""
NODE_BIN=""
SYSTEM_NODE="$(command -v node 2>/dev/null || true)"
if [ -n "$SYSTEM_NODE" ] && node_ok "$SYSTEM_NODE" && command -v npm >/dev/null 2>&1; then
  NODE="$SYSTEM_NODE"
else
  case "$(uname -s)" in
    Darwin) NODE_OS="darwin" ;;
    Linux) NODE_OS="linux" ;;
    *) die "Node.js 22.18 or newer is required: https://nodejs.org" ;;
  esac
  case "$(uname -m)" in
    x86_64|amd64) NODE_ARCH="x64" ;;
    arm64|aarch64) NODE_ARCH="arm64" ;;
    *) die "no official Node.js build for $(uname -m); install Node.js 22.18 or newer: https://nodejs.org" ;;
  esac
  # Node's Linux builds need glibc; on musl (Alpine) use the package manager's Node instead.
  if [ "$NODE_OS" = "linux" ] && { [ -e /etc/alpine-release ] || ldd --version 2>&1 | grep -qi musl; }; then
    die "Node.js 22.18 or newer is required (on Alpine: apk add nodejs npm)"
  fi
  NODE_DIR="$HOME_DIR/runtime/node/v$NODE_VERSION"
  if ! node_ok "$NODE_DIR/bin/node" || [ ! -x "$NODE_DIR/bin/npm" ]; then
    if [ -n "$SYSTEM_NODE" ]; then say "Node.js $("$SYSTEM_NODE" --version 2>/dev/null || echo '?') is older than 22.18; fetching Node.js $NODE_VERSION for Threebot"
    else say "Fetching Node.js $NODE_VERSION for Threebot"; fi
    NODE_ARCHIVE="node-v$NODE_VERSION-$NODE_OS-$NODE_ARCH.tar.gz"
    fetch "$NODE_BASE_URL/v$NODE_VERSION/$NODE_ARCHIVE" "$TMP/$NODE_ARCHIVE" || die "download failed: $NODE_BASE_URL/v$NODE_VERSION/$NODE_ARCHIVE"
    fetch "$NODE_BASE_URL/v$NODE_VERSION/SHASUMS256.txt" "$TMP/SHASUMS256.txt" || die "download failed: Node.js SHASUMS256.txt"
    NODE_EXPECTED="$(awk -v f="$NODE_ARCHIVE" '$2==f || $2=="*"f {print $1}' "$TMP/SHASUMS256.txt")"
    [ -n "$NODE_EXPECTED" ] || die "SHASUMS256.txt has no entry for $NODE_ARCHIVE"
    NODE_ACTUAL="$(sha256 "$TMP/$NODE_ARCHIVE")"
    [ "$NODE_EXPECTED" = "$NODE_ACTUAL" ] || die "checksum mismatch for $NODE_ARCHIVE (expected $NODE_EXPECTED, got $NODE_ACTUAL)"
    mkdir -p "$HOME_DIR/runtime/node"
    NODE_STAGING="$(mktemp -d "$HOME_DIR/runtime/node/.staging-XXXXXX")"
    tar -xzf "$TMP/$NODE_ARCHIVE" -C "$NODE_STAGING" --strip-components=1 || { rm -rf "$NODE_STAGING"; die "couldn't unpack $NODE_ARCHIVE"; }
    rm -rf "$NODE_DIR"
    mv "$NODE_STAGING" "$NODE_DIR"
    node_ok "$NODE_DIR/bin/node" || die "the downloaded Node.js doesn't run on this machine"
  fi
  NODE="$NODE_DIR/bin/node"
  NODE_BIN="$NODE_DIR/bin"
  # npm's launcher finds node through PATH.
  PATH="$NODE_BIN:$PATH"
  export PATH
fi

VERSION="${THREEBOT_VERSION:-}"
if [ -z "$VERSION" ]; then
  if [ "$CHANNEL" = "nightly" ]; then
    RELEASES_URL="${THREEBOT_RELEASES_URL:-https://api.github.com/repos/$REPO/releases?per_page=50}"
    fetch "$RELEASES_URL" "$TMP/releases.json" || die "couldn't list releases"
    VERSION="$("$NODE" --input-type=commonjs - "$TMP/releases.json" "${THREEBOT_RELEASE_BASE_URL:+1}" <<'EOF'
const fs = require("node:fs");
const list = JSON.parse(fs.readFileSync(process.argv[2], "utf8"));
const mirror = process.argv[3] === "1";
const SEMVER = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?$/;
const NUM = /^\d+$/;
const cmp = (a, b) => {
  const x = SEMVER.exec(a), y = SEMVER.exec(b);
  for (let i = 1; i <= 3; i++) if (+x[i] !== +y[i]) return +x[i] - +y[i];
  if (!x[4] || !y[4]) return x[4] ? -1 : y[4] ? 1 : 0;
  const pa = x[4].split("."), pb = y[4].split(".");
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    if (pa[i] === undefined) return -1;
    if (pb[i] === undefined) return 1;
    if (pa[i] === pb[i]) continue;
    const na = NUM.test(pa[i]), nb = NUM.test(pb[i]);
    if (na && nb) return BigInt(pa[i]) < BigInt(pb[i]) ? -1 : 1;
    if (na !== nb) return na ? -1 : 1;
    return pa[i] < pb[i] ? -1 : 1;
  }
  return 0;
};
const hasAssets = (r, v) => {
  if (mirror) return true;
  const names = new Set((r.assets || []).map((a) => a && a.name));
  return names.has(`threebot-${v}.tar.gz`) && names.has("SHA256SUMS");
};
const prereleases = (Array.isArray(list) ? list : [])
  .filter((r) => r && !r.draft && typeof r.tag_name === "string")
  .map((r) => ({ r, v: r.tag_name.replace(/^v/, "") }))
  .filter(({ r, v }) => SEMVER.test(v) && (r.prerelease || v.includes("-")) && hasAssets(r, v));
const nightlies = prereleases.filter(({ v }) => /-nightly\.\d{8}\.\d+$/.test(v));
const pool = nightlies.length ? nightlies : prereleases;
pool.sort((a, b) => cmp(b.v, a.v));
if (pool[0]) process.stdout.write(pool[0].v);
EOF
)"
    [ -n "$VERSION" ] || die "couldn't find a nightly release"
  else
    RELEASES_URL="${THREEBOT_RELEASES_URL:-https://api.github.com/repos/$REPO/releases/latest}"
    fetch "$RELEASES_URL" "$TMP/latest.json" || die "couldn't find the latest release"
    VERSION="$("$NODE" --input-type=commonjs - "$TMP/latest.json" <<'EOF'
const fs = require("node:fs");
const data = JSON.parse(fs.readFileSync(process.argv[2], "utf8"));
if (Array.isArray(data)) {
  const SEMVER = /^(\d+)\.(\d+)\.(\d+)$/;
  const stables = data
    .filter((r) => r && !r.draft && !r.prerelease && typeof r.tag_name === "string")
    .map((r) => r.tag_name.replace(/^v/, ""))
    .filter((v) => SEMVER.test(v))
    .sort((a, b) => {
      const x = a.split(".").map(Number), y = b.split(".").map(Number);
      for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return y[i] - x[i];
      return 0;
    });
  if (stables[0]) process.stdout.write(stables[0]);
} else if (data && typeof data.tag_name === "string") {
  process.stdout.write(data.tag_name.replace(/^v/, ""));
}
EOF
)"
    [ -n "$VERSION" ] || die "couldn't read the latest release"
  fi
fi
VERSION="${VERSION#v}"
ARCHIVE="threebot-$VERSION.tar.gz"

say "Downloading Threebot $VERSION"
fetch "$BASE_URL/v$VERSION/$ARCHIVE" "$TMP/$ARCHIVE" || die "download failed: $BASE_URL/v$VERSION/$ARCHIVE"
fetch "$BASE_URL/v$VERSION/SHA256SUMS" "$TMP/SHA256SUMS" || die "download failed: SHA256SUMS"
EXPECTED="$(awk -v f="$ARCHIVE" '$2==f || $2=="*"f {print $1}' "$TMP/SHA256SUMS")"
[ -n "$EXPECTED" ] || die "SHA256SUMS has no entry for $ARCHIVE"
ACTUAL="$(sha256 "$TMP/$ARCHIVE")"
[ "$EXPECTED" = "$ACTUAL" ] || die "checksum mismatch for $ARCHIVE (expected $EXPECTED, got $ACTUAL)"

VERSIONS="$HOME_DIR/runtime/versions"
TARGET="$VERSIONS/$VERSION"
mkdir -p "$VERSIONS"
if [ ! -f "$TARGET/.install-complete" ]; then
  STAGING="$(mktemp -d "$VERSIONS/.staging-XXXXXX")"
  tar -xzf "$TMP/$ARCHIVE" -C "$STAGING" --strip-components=1
  say "Installing server dependencies"
  (cd "$STAGING/server" && npm ci --omit=dev --no-audit --no-fund --loglevel=error) || { rm -rf "$STAGING"; die "npm ci failed"; }
  date > "$STAGING/.install-complete"
  rm -rf "$TARGET"
  mv "$STAGING" "$TARGET"
fi

# `current` is the version the service runs; the one it replaces stays as `previous`.
RUNTIME="$HOME_DIR/runtime"
if [ -L "$RUNTIME/current" ] && [ "$(readlink "$RUNTIME/current")" != "$TARGET" ]; then
  ln -sfn "$(readlink "$RUNTIME/current")" "$RUNTIME/previous"
fi
ln -sfn "$TARGET" "$RUNTIME/current"

mkdir -p "$BIN_DIR"
# A private Node also leads PATH for `threebot`, so `threebot update` finds its npm.
if [ -n "$NODE_BIN" ]; then NODE_PATH_LINE="PATH=\"$NODE_BIN:\$PATH\" "; else NODE_PATH_LINE=""; fi
cat > "$BIN_DIR/threebot" <<EOF
#!/bin/sh
# Written by the Threebot installer: runs the installed version.
${NODE_PATH_LINE}THREEBOT_HOME="\${THREEBOT_HOME:-$HOME_DIR}" exec "$NODE" "$RUNTIME/current/server/cli.mjs" "\$@"
EOF
chmod 755 "$BIN_DIR/threebot"

# Put `threebot` on PATH for new terminals: one line in the shell's startup file, added once.
on_path=""
case ":$PATH:" in *":$BIN_DIR:"*) on_path=1 ;; esac
if [ -z "$on_path" ] && [ -z "$NO_PATH" ]; then
  case "$(basename "${SHELL:-sh}")" in
    zsh) RC="${ZDOTDIR:-$HOME}/.zshrc"; RC_LINE="export PATH=\"$BIN_DIR:\$PATH\"" ;;
    bash)
      if [ "$(uname -s)" = "Darwin" ]; then RC="$HOME/.bash_profile"; else RC="$HOME/.bashrc"; fi
      RC_LINE="export PATH=\"$BIN_DIR:\$PATH\"" ;;
    fish) RC="${XDG_CONFIG_HOME:-$HOME/.config}/fish/conf.d/threebot.fish"; RC_LINE="fish_add_path -g \"$BIN_DIR\"" ;;
    *) RC="$HOME/.profile"; RC_LINE="export PATH=\"$BIN_DIR:\$PATH\"" ;;
  esac
  if [ -f "$RC" ] && grep -Fq "$BIN_DIR" "$RC"; then
    :
  elif mkdir -p "$(dirname "$RC")" && printf '\n# Added by the Threebot installer\n%s\n' "$RC_LINE" >> "$RC"; then
    say "Added $BIN_DIR to your PATH in $RC (new terminals pick it up)."
  else
    say "Couldn't update $RC: add $BIN_DIR to your PATH, or run $BIN_DIR/threebot directly."
  fi
elif [ -z "$on_path" ]; then
  say "Add $BIN_DIR to your PATH, or run $BIN_DIR/threebot directly."
fi

say ""
say "Threebot $VERSION is installed."
if [ -n "$NO_UP" ]; then
  say "Next: run \`threebot up\` — it installs T3 Code automatically if needed, starts Threebot in the background, and guides you through setting up an AI provider."
  exit 0
fi

# `threebot up` needs no input. Under `curl … | sh` stdin is this script, so give it /dev/null.
say "Starting Threebot (threebot up)…"
"$BIN_DIR/threebot" up </dev/null || die "Threebot is installed, but \`threebot up\` failed (see above). Fix that, then run: $BIN_DIR/threebot up"
