// Each AI provider's command-line app: how its vendor says to install it and sign in, per platform. None
// needs npm or Node, which Threebot's installer doesn't put on a clean machine. The gateway's sign-in
// fallback and the setup screens both read this table. Read on 2026-12-30 from:
//   Claude Code  https://code.claude.com/docs/en/setup
//   Codex        https://learn.chatgpt.com/docs/codex/cli
//   Antigravity  https://antigravity.google/docs/install?tab=cli
//   OpenCode     https://opencode.ai/docs/ (Windows: a zip to download, no command)
// Cursor isn't here: T3 Code talks to it through Cursor's SDK, so there is nothing to install.

export type ProviderCli = {
  /** The app's own name, as people see it ("Claude Code" is the app, "Claude" the provider). */
  app: string;
  /** Who makes it: the installer and T3 Code's own download both come from them. */
  vendor: string;
  install: { posix: string; windows: string | null };
  signIn: string;
  /** Signing in from a terminal with no browser, when that takes another command. */
  signInHeadless?: string;
  /** What to do once `signIn` has started, when it isn't obvious. */
  signInNote?: string;
};

export const PROVIDER_CLIS: Readonly<Record<string, ProviderCli>> = {
  claudeAgent: {
    app: "Claude Code", vendor: "Anthropic",
    install: { posix: "curl -fsSL https://claude.ai/install.sh | bash", windows: "irm https://claude.ai/install.ps1 | iex" },
    signIn: "claude auth login",
  },
  codex: {
    app: "Codex", vendor: "OpenAI",
    install: { posix: "curl -fsSL https://chatgpt.com/codex/install.sh | sh", windows: 'powershell -ExecutionPolicy ByPass -c "irm https://chatgpt.com/codex/install.ps1 | iex"' },
    signIn: "codex login", signInHeadless: "codex login --device-auth",
  },
  antigravity: {
    app: "Antigravity CLI", vendor: "Google",
    install: { posix: "curl -fsSL https://antigravity.google/cli/install.sh | bash", windows: "irm https://antigravity.google/cli/install.ps1 | iex" },
    signIn: "agy login", signInHeadless: "agy login --no-browser",
  },
  opencode: {
    app: "OpenCode", vendor: "OpenCode",
    install: { posix: "curl -fsSL https://opencode.ai/v2/install | bash", windows: null },
    signIn: "opencode", signInNote: "In OpenCode, type /connect and choose a provider.",
  },
};

/** The vendor's install command on `platform` (Node's `process.platform`), or null where there isn't one. */
export function providerInstallCommand(driver: string, platform: string): string | null {
  const install = Object.hasOwn(PROVIDER_CLIS, driver) ? PROVIDER_CLIS[driver].install : null;
  return install && (platform === "win32" ? install.windows : install.posix);
}
