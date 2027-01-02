// Whether this page is the one in the browser extension's side panel, for what has to know before the rest of the app
// runs. Strict activation, with who is framing it, is in browserEmbed.ts.

/** In the panel's own sessionStorage: a reload, as after an update, comes back without the query the panel opened it with. */
const MARK = "tb-sidepanel";

/** `location` is missing in the stand-in windows that tests and server rendering use; this runs on import. */
function openedAsSidepanel(): boolean {
  // In a tab of its own it is the ordinary app, whatever its address says.
  if (typeof window === "undefined" || window.parent === window) return false;
  const asked = new URLSearchParams(window.location?.search ?? "").get("embed") === "sidepanel";
  try {
    if (asked) sessionStorage.setItem(MARK, "1");
    return asked || sessionStorage.getItem(MARK) === "1";
  } catch { return asked; }
}

// Kept once seen: the app's router takes the query away.
let seen = openedAsSidepanel();
export const inSidepanel = (): boolean => seen ||= openedAsSidepanel();

/**
 * What a WebSocket opened in the side panel adds to its address, or null outside it. Chrome gives the extension's key
 * to requests only, so each socket needs a ticket. Without one the socket is refused and tried again like any other.
 */
export function panelSocketQuery(): Promise<string> | null {
  if (!inSidepanel()) return null;
  return fetch("/api/browser-devices/self/socket-ticket", { method: "POST", signal: AbortSignal.timeout(10_000) })
    .then(async (answer) => answer.ok ? `panel-ticket=${encodeURIComponent((await answer.json() as { ticket: string }).ticket)}` : "")
    .catch(() => "");
}

export function leaveSidepanelForTest(): void { seen = false; }
