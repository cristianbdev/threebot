import type { Provider } from "./types";
import { PROVIDER_CLIS, providerInstallCommand } from "../../../shared/provider-cli.mts";

export type SetupPlatform = "win32" | "darwin" | "linux";

export type ProviderGuideStep = {
  label: string;
  command?: string;
  note?: string;
};

export type ProviderGuide = {
  id: string;
  driver: string;
  displayName: string;
  summary: string;
  /** Ready, disabled in T3 settings, or needs install / sign-in. */
  state: "ready" | "needs-setup" | "disabled";
  statusLabel: string;
  detail: string | null;
  modelCount: number;
  steps: ProviderGuideStep[];
  docsUrl?: string;
};

type ProviderRecipe = {
  driver: string;
  defaultName: string;
  summary: string;
  docsUrl: string;
  /** `headless`: the Threebot machine has no desktop, so sign-in must work from an SSH terminal. */
  steps: (platform: SetupPlatform, headless: boolean) => ProviderGuideStep[];
};

const NEW_TERMINAL = "If the command isn't found, open a new terminal first.";
/** Install and sign in with the vendor's own installer (shared/provider-cli.mts). */
function cliSteps(driver: string, platform: SetupPlatform, headless: boolean, notes: { signIn?: string; headless?: string; noInstaller?: string } = {}): ProviderGuideStep[] {
  const cli = PROVIDER_CLIS[driver];
  const install = providerInstallCommand(driver, platform);
  const headlessCommand = headless ? cli.signInHeadless : undefined;
  return [
    { label: `Install ${cli.app}`, ...(install ? { command: install } : { note: notes.noInstaller }) },
    { label: "Sign in", command: headlessCommand ?? cli.signIn, note: [cli.signInNote, headless ? notes.headless : notes.signIn, NEW_TERMINAL].filter(Boolean).join(" ") },
  ];
}

const RECIPES: ProviderRecipe[] = [
  {
    driver: "claudeAgent",
    defaultName: "Claude",
    summary: "Use your Claude Pro / Max subscription or an Anthropic API key.",
    docsUrl: "https://code.claude.com/docs/en/setup",
    steps: (platform, headless) => cliSteps("claudeAgent", platform, headless, {
      headless: "With no browser here, it prints a sign-in link: open it on your phone or laptop, then paste the code back into this terminal. For API billing instead of a subscription, use `claude auth login --console`.",
    }),
  },
  {
    driver: "codex",
    defaultName: "Codex",
    summary: "Use your ChatGPT Plus / Pro subscription or an OpenAI API key.",
    docsUrl: "https://learn.chatgpt.com/docs/codex/cli",
    steps: (platform, headless) => cliSteps("codex", platform, headless, {
      headless: "Shows a link and a code to enter on any device. To use an API key instead: `printenv OPENAI_API_KEY | codex login --with-api-key`.",
    }),
  },
  {
    driver: "antigravity",
    defaultName: "Antigravity",
    summary: "Use Gemini 4 & Google AI plans through Antigravity.",
    docsUrl: "https://antigravity.google/docs/install?tab=cli",
    steps: (platform, headless) => cliSteps("antigravity", platform, headless, {
      headless: "Without a desktop, it prints a sign-in link: open it on your phone or laptop, then paste the code back into this terminal.",
    }),
  },
  {
    driver: "opencode",
    defaultName: "OpenCode",
    summary: "Use API keys (OpenRouter, Anthropic, OpenAI) or Ollama / local models.",
    docsUrl: "https://opencode.ai/docs/",
    steps: (platform, headless) => cliSteps("opencode", platform, headless, {
      noInstaller: "On Windows, download the zip from the provider docs below and put opencode.exe in a folder on your PATH.",
    }),
  },
  {
    // T3 Code reaches Cursor through Cursor's SDK: no app to install, and only its own sign-in counts.
    driver: "cursor",
    defaultName: "Grok Build",
    summary: "Use your paid Grok Build plan (formerly Cursor), or an API key.",
    docsUrl: "https://github.com/pingdotgg/t3code/blob/main/docs/user/providers-grok.md",
    steps: () => [],
  },
];

const RECIPE_BY_DRIVER = new Map(RECIPES.map((recipe) => [recipe.driver, recipe]));

export function detectSetupPlatform(serverPlatform?: string | null): SetupPlatform {
  if (serverPlatform === "win32" || serverPlatform === "darwin" || serverPlatform === "linux") return serverPlatform;
  if (typeof navigator !== "undefined") {
    const ua = `${navigator.platform ?? ""} ${navigator.userAgent ?? ""}`.toLowerCase();
    if (ua.includes("win")) return "win32";
    if (ua.includes("mac")) return "darwin";
  }
  return "linux";
}

function stateOf(provider: Provider): ProviderGuide["state"] {
  if (provider.enabled && provider.status === "ready") return "ready";
  if (!provider.enabled || provider.status === "disabled") return "disabled";
  return "needs-setup";
}

function statusLabelFor(provider: Provider, state: ProviderGuide["state"]): string {
  if (state === "ready") return "Ready";
  if (state === "disabled") return "Disabled in T3 Code";
  if (provider.auth?.status === "unauthenticated") return "Sign in needed";
  return "Setup needed";
}

function detailFor(provider: Provider, state: ProviderGuide["state"]): string | null {
  if (state === "ready") {
    const parts = [provider.auth?.label ?? provider.auth?.type, provider.models.length ? `${provider.models.length} model${provider.models.length === 1 ? "" : "s"}` : null].filter(Boolean);
    return parts.join(" · ") || null;
  }
  if (provider.message) return provider.message;
  if (provider.auth?.status === "unauthenticated") return "Sign in with the provider's CLI, then click Check providers.";
  return null;
}

/**
 * Merge live T3 Code provider statuses with actionable setup guides.
 * Ready providers appear first, followed by enabled providers needing setup, then disabled ones.
 */
export function buildProviderGuides(
  allProviders: readonly Provider[],
  platform: SetupPlatform,
  { headless = false }: { headless?: boolean } = {},
): ProviderGuide[] {
  const cards: ProviderGuide[] = [];
  const seenDrivers = new Set<string>();

  for (const provider of allProviders) {
    seenDrivers.add(provider.driver);
    const recipe = RECIPE_BY_DRIVER.get(provider.driver);
    const state = stateOf(provider);
    cards.push({
      id: provider.instanceId,
      driver: provider.driver,
      displayName: provider.displayName || recipe?.defaultName || provider.instanceId,
      summary: recipe?.summary ?? "Configured in T3 Code.",
      state,
      statusLabel: statusLabelFor(provider, state),
      detail: detailFor(provider, state),
      modelCount: provider.models?.length ?? 0,
      steps: recipe ? recipe.steps(platform, headless) : [],
      docsUrl: recipe?.docsUrl,
    });
  }

  // If T3 hasn't listed one of the core recipes yet, still offer the primary guides.
  for (const recipe of RECIPES.slice(0, 4)) {
    if (seenDrivers.has(recipe.driver)) continue;
    cards.push({
      id: recipe.driver,
      driver: recipe.driver,
      displayName: recipe.defaultName,
      summary: recipe.summary,
      state: "needs-setup",
      statusLabel: "Not configured",
      detail: null,
      modelCount: 0,
      steps: recipe.steps(platform, headless),
      docsUrl: recipe.docsUrl,
    });
  }

  const rank = (card: ProviderGuide) => (card.state === "ready" ? 0 : card.state === "needs-setup" ? 1 : 2);
  const recipeIndex = (driver: string) => {
    const idx = RECIPES.findIndex((r) => r.driver === driver);
    return idx === -1 ? 99 : idx;
  };
  return cards.sort((a, b) => rank(a) - rank(b) || recipeIndex(a.driver) - recipeIndex(b.driver) || a.displayName.localeCompare(b.displayName));
}
