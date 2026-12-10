// `threebot up` ends by opening the app in the browser, so the one-line install lands in the first-run wizard.
import { spawn } from "node:child_process";
import { isHeadless } from "./t3-setup.mts";

/** Whether to open a browser: not when asked not to, in CI, over SSH, or with no desktop to open it on. */
export function shouldOpenBrowser({ flag, env = process.env, platform = process.platform }: { flag?: string | boolean; env?: NodeJS.ProcessEnv; platform?: NodeJS.Platform }): boolean {
  if (flag === false || /^(1|true|yes)$/i.test(env.THREEBOT_NO_OPEN ?? "")) return false;
  if (env.CI && !/^(0|false|no)$/i.test(env.CI)) return false;
  if (env.SSH_CONNECTION || env.SSH_TTY) return false;
  if (!["darwin", "linux", "win32"].includes(platform)) return false;
  return !isHeadless({ platform, env });
}

/** The command that opens <url> in the default browser. */
export function openCommand(url: string, platform: NodeJS.Platform = process.platform): [string, string[]] {
  if (platform === "darwin") return ["open", [url]];
  // Not `cmd /c start`: cmd would read `&` in a URL as a command separator.
  if (platform === "win32") return ["rundll32.exe", ["url.dll,FileProtocolHandler", url]];
  return ["xdg-open", [url]];
}

/** Opens <url>; never throws or keeps the CLI alive. False when the opener couldn't start. */
export function openBrowser(url: string, { platform = process.platform, spawnImpl = spawn }: { platform?: NodeJS.Platform; spawnImpl?: typeof spawn } = {}): Promise<boolean> {
  const [command, args] = openCommand(url, platform);
  return new Promise((resolve) => {
    try {
      const child = spawnImpl(command, args, { detached: true, stdio: "ignore", windowsHide: true });
      child.once("error", () => resolve(false));
      child.once("spawn", () => { child.unref(); resolve(true); });
    } catch {
      resolve(false);
    }
  });
}
