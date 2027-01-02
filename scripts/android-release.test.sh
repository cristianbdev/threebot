#!/usr/bin/env bash
# Runs the release's signing commands on a real unsigned APK with a throwaway key, then every way they must refuse.
# Needs Java (keytool) and the network for the pinned build-tools. mobile.yml runs it after the APK build.
#   scripts/android-release.test.sh <unsigned.apk> <version> [debug.apk]
set -euo pipefail
here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
unsigned="$1" version="$2"
work="$(mktemp -d "${RUNNER_TEMP:-${TMPDIR:-/tmp}}/android-release-test.XXXXXX")"
trap 'rm -rf "$work"' EXIT
tools="$work/tools"
mkdir "$work/tmp"
release() { env -u GITHUB_ACTIONS RUNNER_TEMP="$work/tmp" TMPDIR="$work/tmp" "$here/android-release.sh" "$@"; }

keystore() { # <file> <alias> <password>
  KEY_PASSWORD="$3" keytool -genkeypair -keystore "$1" -storetype PKCS12 -alias "$2" -storepass:env KEY_PASSWORD \
    -keyalg RSA -keysize 2048 -validity 2 -dname CN=Throwaway 2>/dev/null
}
signed_with() { # <keystore> <password> <out> [in]
  ANDROID_KEYSTORE_BASE64="$(base64 <"$1" | tr -d '\n')" ANDROID_KEYSTORE_PASSWORD="$2" release sign "$tools" "${4:-$unsigned}" "$3"
}
refuses() { # <expected message> <command…>
  local want="$1" output
  shift
  if output="$("$@" 2>&1)"; then echo "FAIL: accepted, but should say: $want" >&2; exit 1; fi
  grep -qF -- "$want" <<<"$output" || { printf 'FAIL: expected "%s", got:\n%s\n' "$want" "$output" >&2; exit 1; }
  if grep -qF -- "$password" <<<"$output"; then echo "FAIL: the password was printed" >&2; exit 1; fi
  echo "ok: refuses ($want)"
}

password="throwaway-$RANDOM$RANDOM"
keystore "$work/ours.p12" threebot "$password"
keystore "$work/other.p12" threebot "$password"
keystore "$work/alias.p12" someone "$password"
keytool -list -v -keystore "$work/ours.p12" -storepass "$password" 2>/dev/null |
  sed -n 's/.*SHA256: //p' | head -1 | tr -d ':\n' | tr A-F a-f >"$work/cert"

release tools "$tools"
release check "$tools" "$unsigned" "$version"
signed_with "$work/ours.p12" "$password" "$work/signed.apk"
release verify "$tools" "$work/signed.apk" "$version" "$work/cert"
echo "ok: signs and verifies"

signed_with "$work/other.p12" "$password" "$work/other.apk"
refuses "signed with certificate" release verify "$tools" "$work/other.apk" "$version" "$work/cert"
refuses "signed with certificate" release verify "$tools" "$work/signed.apk" "$version"
refuses "no valid signature" release verify "$tools" "$unsigned" "$version" "$work/cert"
cp "$work/signed.apk" "$work/tampered.apk"
printf 'x' | dd of="$work/tampered.apk" bs=1 seek=4096 conv=notrunc 2>/dev/null
refuses "android-release:" release verify "$tools" "$work/tampered.apk" "$version" "$work/cert"
refuses "expected dev.threebot.mobile 9.9.9" release check "$tools" "$unsigned" 9.9.9
refuses "not a stable version" release check "$tools" "$unsigned" 0.1.72-nightly.20270101.1
refuses "not a stable version" release check "$tools" "$unsigned" 0.1000.1
refuses "missing or empty" release check "$tools" "$work/none.apk" "$version"
refuses "not a readable APK" release check "$tools" "$work/cert" "$version"
refuses "must be set" env -u ANDROID_KEYSTORE_BASE64 -u ANDROID_KEYSTORE_PASSWORD "$here/android-release.sh" sign "$tools" "$unsigned" "$work/none.apk"
refuses "could not sign" signed_with "$work/alias.p12" "$password" "$work/none.apk"
refuses "could not sign" env ANDROID_KEYSTORE_BASE64="$(base64 <"$work/ours.p12" | tr -d '\n')" ANDROID_KEYSTORE_PASSWORD=wrong RUNNER_TEMP="$work/tmp" "$here/android-release.sh" sign "$tools" "$unsigned" "$work/none.apk"
if [ -n "${3:-}" ]; then # the debug APK, by its own package name and then as if it had the release's
  refuses "expected dev.threebot.mobile $version" release check "$tools" "$3" "$version"
  mkdir -p "$work/renamed/android-16"
  printf '#!/bin/sh\n"%s" "$@" | sed "1s/name=.dev.threebot.mobile[^ ]*/name='"'dev.threebot.mobile'"'/; 1s/versionName=[^ ]*/versionName='"'%s'"'/"\n' "$tools/android-16/aapt2" "$version" >"$work/renamed/android-16/aapt2"
  chmod +x "$work/renamed/android-16/aapt2"
  refuses "the APK is debuggable" release check "$work/renamed" "$3" "$version"
fi
[ ! -e "$work/none.apk" ] || { echo "FAIL: a refused run left an APK" >&2; exit 1; }
[ -z "$(ls -A "$work/tmp")" ] || { echo "FAIL: key files were left behind: $(ls "$work/tmp")" >&2; exit 1; }
echo "All Android release checks passed."
