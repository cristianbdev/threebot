#!/usr/bin/env bash
# Signs the Android release APK that an unprivileged job built (.github/workflows/release.yml, job android-sign).
# Nothing here runs Gradle, npm or code from the APK. Only `sign` sees the key.
#
#   android-release.sh tools  <dir>                  download the pinned build-tools into <dir>
#   android-release.sh check  <dir> <apk> <version>  package, versionName, versionCode and debuggable are right
#   android-release.sh sign   <dir> <unsigned.apk> <signed.apk>
#       reads ANDROID_KEYSTORE_BASE64 (PKCS12, alias threebot) and ANDROID_KEYSTORE_PASSWORD
#   android-release.sh verify <dir> <apk> <version> [cert-file]
#       `check`, plus one signer with the certificate in cert-file (default mobile/android/signing-cert.sha256)
#
# mobile.yml runs the same commands on every mobile change, with a throwaway key.
set -euo pipefail
umask 077

PACKAGE=dev.threebot.mobile
KEY_ALIAS=threebot
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"

fail() {
  if [ "${GITHUB_ACTIONS:-}" = true ]; then echo "::error title=Android release::$*"; fi
  echo "android-release: $*" >&2
  exit 1
}

sha256() { shasum -a 256 "$1" | cut -d' ' -f1; }

# Stable versions only. mobile/android/build.gradle uses the same formula, and the limits keep it increasing.
version_code() {
  [[ "$1" =~ ^(0|[1-9][0-9]?)\.(0|[1-9][0-9]{0,2})\.(0|[1-9][0-9]{0,3})$ ]] || fail "$1 is not a stable version"
  echo $((BASH_REMATCH[1] * 10000000 + BASH_REMATCH[2] * 10000 + BASH_REMATCH[3]))
}

apksigner() { "${JAVA_HOME:+$JAVA_HOME/bin/}java" -jar "$TOOLS/android-16/lib/apksigner.jar" "$@"; }

tools() {
  local archive sum
  case "$(uname -s)" in
    Linux) archive=build-tools_r36_linux.zip sum=5d9ac77fb6ff43d9da518a337b4fcf8f9097113df531d99ccefe80ef7ce8250b ;;
    Darwin) archive=build-tools_r36_macosx.zip sum=04e7f3a72044de4926fa038fa0e251a37bba1e1c3fb8beab6f8401bfd9eb4bf3 ;;
    *) fail "no pinned build-tools for $(uname -s)" ;;
  esac
  mkdir -p "$TOOLS"
  curl -fsSL --proto '=https' --tlsv1.2 --retry 3 --max-time 300 "https://dl.google.com/android/repository/$archive" -o "$TOOLS/$archive"
  [ "$(sha256 "$TOOLS/$archive")" = "$sum" ] || fail "$archive does not match its pinned checksum"
  unzip -q -o "$TOOLS/$archive" -d "$TOOLS"
  rm -f "$TOOLS/$archive"
}

check() {
  local apk="$1" version="$2" code badging
  code="$(version_code "$version")"
  [ -s "$apk" ] || fail "$apk is missing or empty"
  badging="$("$TOOLS/android-16/aapt2" dump badging "$apk")" || fail "$apk is not a readable APK"
  [[ "$badging" == "package: name='$PACKAGE' versionCode='$code' versionName='$version' "* ]] ||
    fail "expected $PACKAGE $version ($code), got: ${badging%%$'\n'*}"
  if grep -q '^application-debuggable' <<<"$badging"; then fail "the APK is debuggable"; fi
  if grep -q '^testOnly=' <<<"$badging"; then fail "the APK is test-only"; fi
  echo "$PACKAGE $version ($code), not debuggable"
}

sign() {
  local unsigned="$1" signed="$2" keystore="${ANDROID_KEYSTORE_BASE64:-}" password="${ANDROID_KEYSTORE_PASSWORD:-}"
  # From here only apksigner gets the password, and no child process inherits the key.
  unset ANDROID_KEYSTORE_BASE64 ANDROID_KEYSTORE_PASSWORD
  [ -n "$keystore" ] && [ -n "$password" ] || fail "ANDROID_KEYSTORE_BASE64 and ANDROID_KEYSTORE_PASSWORD must be set"
  WORK="$(mktemp -d "${RUNNER_TEMP:-${TMPDIR:-/tmp}}/android-sign.XXXXXX")"
  trap 'rm -rf "$WORK"' EXIT
  trap 'exit 130' INT TERM HUP
  rm -f "$signed"
  "$TOOLS/android-16/zipalign" -P 16 4 "$unsigned" "$WORK/aligned.apk" || fail "zipalign failed"
  printf '%s' "$keystore" | base64 --decode >"$WORK/key.p12" 2>/dev/null || fail "ANDROID_KEYSTORE_BASE64 is not base64"
  KEYSTORE_PASSWORD="$password" apksigner sign --ks "$WORK/key.p12" --ks-type PKCS12 --ks-key-alias "$KEY_ALIAS" \
    --ks-pass env:KEYSTORE_PASSWORD --v4-signing-enabled false --out "$WORK/signed.apk" "$WORK/aligned.apk" || fail "apksigner could not sign the APK"
  rm -f "$WORK/key.p12"
  mv "$WORK/signed.apk" "$signed"
  chmod 644 "$signed"
}

verify() {
  local apk="$1" version="$2" cert_file="${3:-$ROOT/mobile/android/signing-cert.sha256}" expected report certs
  expected="$(tr -d '[:space:]' <"$cert_file")"
  [[ "$expected" =~ ^[0-9a-f]{64}$ ]] || fail "$cert_file does not hold a SHA-256"
  check "$apk" "$version"
  report="$(apksigner verify --verbose --print-certs "$apk")" || fail "$apk has no valid signature"
  grep -qx 'Number of signers: 1' <<<"$report" || fail "expected exactly one signer"
  grep -qx 'Verified using v2 scheme (APK Signature Scheme v2): true' <<<"$report" || fail "no v2 signature"
  certs="$(sed -n 's/.*certificate SHA-256 digest: //p' <<<"$report" | sort -u)"
  [ "$certs" = "$expected" ] || fail "signed with certificate ${certs//$'\n'/ }, expected $expected"
  "$TOOLS/android-16/zipalign" -c -P 16 4 "$apk" >/dev/null || fail "the signed APK is not aligned"
  echo "Signed by $expected"
}

command="${1:-}"
TOOLS="${2:-}"
[ -n "$TOOLS" ] || fail "usage: tools|check|sign|verify <tools-dir> …"
shift 2
case "$command:$#" in
  tools:0 | check:2 | sign:2 | verify:2 | verify:3) "$command" "$@" ;;
  *) fail "unknown command or wrong arguments: $command" ;;
esac
