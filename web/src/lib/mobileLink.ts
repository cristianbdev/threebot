import type { AccessState } from "./api";
import { isAndroidWebView } from "./nativeShare.ts";

/** What the phone should open: the private Tailscale link, the public Cloudflare one, or nothing set up yet. */
export type MobileLink = { kind: "tailscale" | "cloudflare"; url: string } | { kind: "none" };

/** Tailscale wins while it is serving; a Cloudflare link stands in; neither on leaves the chooser. */
export function mobileLink(state: AccessState): MobileLink {
  const ts = state.tailscale, tunnel = state.tunnel;
  if (ts.enabled && ts.url && ts.serving !== false) return { kind: "tailscale", url: ts.url };
  if (!state.landingOnly && tunnel.enabled && tunnel.url) return { kind: "cloudflare", url: tunnel.url };
  return { kind: "none" };
}

const ANDROID_GUIDE = "https://threebot.dev/docs/mobile-android/";

/**
 * A link that opens this gateway in the Android app (`threebot://connect`), or the guide when the app isn't there.
 * Null off Android, and on a Mac's own Wi-Fi address: the app needs its certificate, which only the code on the Mac carries.
 */
export function appConnectLink(userAgent: string, origin: string): string | null {
  if (!/\bAndroid\b/.test(userAgent) || isAndroidWebView(userAgent) || !origin.startsWith("https://") || origin.endsWith(".local:3788")) return null;
  return `intent://connect?url=${encodeURIComponent(`${origin}/`)}#Intent;scheme=threebot;S.browser_fallback_url=${encodeURIComponent(ANDROID_GUIDE)};end`;
}
