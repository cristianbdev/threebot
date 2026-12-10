import { useEffect, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import clsx from "clsx";
import { AlertTriangle, ChevronDown, Monitor, Moon, Sun } from "lucide-react";
import {
  BUILTIN_PALETTE_IDS,
  CODE_FONT_PRESETS,
  CUSTOM_CSS_MAX_BYTES,
  DEFAULT_THEME_TYPOGRAPHY,
  SANS_FONT_PRESETS,
  TYPOGRAPHY_BOUNDS,
  normalizeThemePreferences,
  type ThemeAppearance,
  type ThemePreferences,
  type ThemeTypography,
} from "../../../shared/theme-preferences.mts";
import { sanitizeCustomCss } from "../lib/themeCssSanitizer";
import {
  applyThemePreferences,
  loadThemePreferences,
  saveThemePreferences,
  syncFromT3Preferences,
  type T3ThemeSettingsInput,
} from "../lib/themeEngine";
import { PALETTES } from "../lib/themes";
import { useT } from "../i18n";
import { Group, Row, Select } from "./SettingsParts";
import { ThemeLibraryDialog } from "./ThemeLibraryDialog";
import { Modal, Pill, Switch } from "./ui";

export type AccentChoice = "black" | "bot";

export type ThemeCustomizerProps = {
  /** Controlled preferences; omit to manage state locally with localStorage persistence. */
  preferences?: ThemePreferences;
  /** Starting preferences when uncontrolled (defaults to this device's saved preferences). */
  defaultPreferences?: ThemePreferences;
  /** Called whenever the user changes any theme preference, with the state it replaced. */
  onChange?: (next: ThemePreferences, previous: ThemePreferences) => void;
  /** Latest T3 Code settings snapshot (e.g. from `server.getSettings` / `server.getConfig().settings`). */
  t3Settings?: T3ThemeSettingsInput | null;
  /** Active Bot's color name or hex for live per-Bot accent tint previews. */
  activeBotColor?: string | null;
  /** Override fetch implementation (used by tests and custom transports). */
  fetchImpl?: typeof fetch;
  /** Automatically apply preferences to the document on change (default true). */
  applyLive?: boolean;
  /** Account accent (Black / Bot color); the Accent row only shows when a handler is given. */
  accent?: AccentChoice;
  onAccentChange?: (accent: AccentChoice) => void;
  /** Per-device settings group rendered between Accent and Typography. */
  deviceSettings?: ReactNode;
};

type Option<T extends string> = { id: T; label: string; icon?: ReactNode };

/** Compact pill radio group with roving focus, in T3 Code's restrained style. */
export function Segmented<T extends string>({ label, value, options, onChange }: { label: string; value: T; options: readonly Option<T>[]; onChange: (next: T) => void }) {
  const refs = useRef<(HTMLButtonElement | null)[]>([]);
  const onKey = (event: KeyboardEvent<HTMLButtonElement>, index: number) => {
    const step = event.key === "ArrowRight" || event.key === "ArrowDown" ? 1 : event.key === "ArrowLeft" || event.key === "ArrowUp" ? -1 : 0;
    if (!step) return;
    event.preventDefault();
    const next = (index + step + options.length) % options.length;
    onChange(options[next].id);
    refs.current[next]?.focus();
  };
  const selectedIndex = Math.max(0, options.findIndex((option) => option.id === value));
  return (
    <div className="appearance-segmented" role="radiogroup" aria-label={label}>
      {options.map((option, index) => (
        <button
          key={option.id}
          ref={(el) => { refs.current[index] = el; }}
          type="button"
          role="radio"
          aria-checked={option.id === value}
          tabIndex={index === selectedIndex ? 0 : -1}
          onClick={() => onChange(option.id)}
          onKeyDown={(event) => onKey(event, index)}
        >
          {option.icon}
          <span>{option.label}</span>
        </button>
      ))}
    </div>
  );
}

const isBuiltin = (id: string) => (BUILTIN_PALETTE_IDS as readonly string[]).includes(id);

function sizeOptions(field: keyof typeof TYPOGRAPHY_BOUNDS, current: number, format: (size: number) => string): [string, string][] {
  const { min, max } = TYPOGRAPHY_BOUNDS[field];
  const sizes = Array.from({ length: max - min + 1 }, (_, i) => min + i);
  if (!sizes.includes(current)) sizes.push(current);
  return sizes.sort((a, b) => a - b).map((size) => [String(size), format(size)]);
}

function fontOptions(presets: readonly (readonly [string, string])[], current: string, customLabel: string): readonly (readonly [string, string])[] {
  return presets.some(([value]) => value === current) ? presets : [[current, customLabel], ...presets];
}

function formatKb(bytes: number): string {
  return bytes < 1024 ? `${bytes} B` : `${(bytes / 1024).toFixed(1)} KB`;
}

export function ThemeCustomizer({
  preferences,
  defaultPreferences,
  onChange,
  t3Settings = null,
  activeBotColor = null,
  fetchImpl,
  applyLive = true,
  accent,
  onAccentChange,
  deviceSettings,
}: ThemeCustomizerProps) {
  const t = useT();
  const [internalPrefs, setInternalPrefs] = useState<ThemePreferences>(() =>
    normalizeThemePreferences(preferences ?? defaultPreferences ?? loadThemePreferences()),
  );
  const prefs = preferences ? normalizeThemePreferences(preferences) : internalPrefs;
  // Several commits can land before React re-renders (e.g. an install resolving after a click); chain them.
  const latest = useRef(prefs);
  latest.current = prefs;

  const commit = (updater: (current: ThemePreferences) => ThemePreferences) => {
    const previous = latest.current;
    const next = normalizeThemePreferences(updater(previous));
    latest.current = next;
    if (!preferences) {
      setInternalPrefs(next);
      saveThemePreferences(next);
    }
    onChange?.(next, previous);
    if (applyLive) applyThemePreferences(next, { activeBotColor });
  };

  useEffect(() => {
    if (applyLive) applyThemePreferences(prefs, { activeBotColor });
  }, [prefs, activeBotColor, applyLive]);

  const [libraryOpen, setLibraryOpen] = useState(false);
  const [cssOpen, setCssOpen] = useState(false);

  const isDarkPreview =
    prefs.appearance === "dark" ||
    (prefs.appearance === "system" && typeof document !== "undefined" && document.documentElement.classList.contains("dark"));

  const activeImported = prefs.importedThemes.find((theme) => theme.id === prefs.activeThemeId && !isBuiltin(theme.id)) ?? null;
  const builtinId = isBuiltin(prefs.activeThemeId) ? prefs.activeThemeId : PALETTES[0].id;
  const colorValue = activeImported ? `theme:${activeImported.id}` : `palette:${builtinId}`;
  const activeBuiltin = PALETTES.find((palette) => palette.id === builtinId) ?? PALETTES[0];
  // Dark-only palettes show Midnight in light mode (as the theme engine does), so the swatch shows what is in effect.
  const lightFallback = PALETTES.find((palette) => palette.id === "midnight")?.light ?? activeBuiltin.dark;
  const [swatchBg, swatchAccent] = activeImported
    ? [activeImported.cssVariables["--bg-app"] ?? "#18181b", activeImported.cssVariables["--accent"] ?? "#60a5fa"]
    : isDarkPreview ? activeBuiltin.dark : (activeBuiltin.light ?? lightFallback);

  const pickColorTheme = (value: string) => {
    const [kind, ...rest] = value.split(":");
    const id = rest.join(":");
    if (kind === "palette") {
      commit((current) => ({ ...current, themeSource: "builtin", activeThemeId: id, matchT3Theme: false }));
      return;
    }
    const theme = prefs.importedThemes.find((item) => item.id === id);
    if (theme) {
      commit((current) => ({ ...current, themeSource: theme.source ?? "vscode", activeThemeId: theme.id, appearance: theme.type, matchT3Theme: false }));
    }
  };

  const toggleMatchT3 = (enabled: boolean) => {
    commit((current) => {
      if (!enabled) {
        return { ...current, matchT3Theme: false, themeSource: current.themeSource === "t3-sync" ? "builtin" : current.themeSource };
      }
      const base: ThemePreferences = { ...current, matchT3Theme: true };
      return t3Settings ? syncFromT3Preferences(t3Settings, base) : { ...base, themeSource: "t3-sync" };
    });
  };

  const setTypography = (patch: Partial<ThemeTypography>) =>
    commit((current) => ({ ...current, typography: { ...current.typography, ...patch } }));

  const px = (size: number) => t("settings.appearance.pixels", { size });
  const custom = t("settings.appearance.customFont");
  const sansOptions = SANS_FONT_PRESETS.map((preset): [string, string] => [preset.value, preset.label]);
  const codeOptions = CODE_FONT_PRESETS.map((preset): [string, string] => [preset.value, preset.label]);
  const composerOptions = [
    ...sansOptions,
    ...CODE_FONT_PRESETS.map((preset): [string, string] => [preset.value, t("settings.appearance.monoFont", { name: preset.label })]),
  ];
  const { typography } = prefs;
  const typographyModified = (Object.keys(DEFAULT_THEME_TYPOGRAPHY) as (keyof ThemeTypography)[]).some(
    (key) => typography[key] !== DEFAULT_THEME_TYPOGRAPHY[key],
  );

  const cssBytes = useMemo(() => sanitizeCustomCss(prefs.customCss, CUSTOM_CSS_MAX_BYTES).bytes, [prefs.customCss]);

  const appearanceOptions: readonly Option<ThemeAppearance>[] = [
    { id: "system", label: t("settings.appearance.themeSystem"), icon: <Monitor size={14} aria-hidden="true" /> },
    { id: "light", label: t("settings.appearance.themeLight"), icon: <Sun size={14} aria-hidden="true" /> },
    { id: "dark", label: t("settings.appearance.themeDark"), icon: <Moon size={14} aria-hidden="true" /> },
  ];
  const accentOptions: readonly Option<AccentChoice>[] = [
    { id: "black", label: t("settings.appearance.accentBlack"), icon: <span className="appearance-dot appearance-black" aria-hidden="true" /> },
    { id: "bot", label: t("settings.appearance.accentBot"), icon: <span className="appearance-dot appearance-spectrum" aria-hidden="true" /> },
  ];

  return (
    <div className="theme-customizer" data-testid="theme-customizer">
      <Group>
        <Row title={t("settings.appearance.themeAria")} desc={t("settings.appearance.themeDesc")}>
          <Segmented
            label={t("settings.appearance.themeAria")}
            value={prefs.appearance}
            options={appearanceOptions}
            onChange={(appearance) => commit((current) => ({ ...current, appearance }))}
          />
        </Row>
        <Row title={t("settings.appearance.colorTheme")} desc={t("settings.appearance.colorThemeDesc")}>
          <span className="appearance-color-picker">
            <span className="theme-swatch" style={{ background: swatchBg }} aria-hidden="true">
              <span style={{ background: swatchAccent }} />
            </span>
            <span className="relative inline-flex min-w-0 max-w-full">
              <select
                aria-label={t("settings.appearance.colorTheme")}
                className="settings-select"
                value={colorValue}
                onChange={(event) => pickColorTheme(event.target.value)}
              >
                <optgroup label={t("settings.appearance.builtIn")}>
                  {PALETTES.map((palette) => (
                    <option key={palette.id} value={`palette:${palette.id}`}>
                      {palette.light ? palette.label : t("settings.appearance.darkOnlyOption", { name: palette.label })}
                    </option>
                  ))}
                </optgroup>
                {prefs.importedThemes.length > 0 && (
                  <optgroup label={t("settings.appearance.installed")}>
                    {prefs.importedThemes.map((theme) => (
                      <option key={theme.id} value={`theme:${theme.id}`}>{theme.name}</option>
                    ))}
                  </optgroup>
                )}
              </select>
              <ChevronDown size={14} aria-hidden="true" className="pointer-events-none absolute right-2.5 top-1/2 -translate-y-1/2 text-muted" />
            </span>
          </span>
        </Row>
        <Row title={t("settings.appearance.moreThemes")} desc={t("settings.appearance.moreThemesDesc")}>
          <Pill variant="soft" aria-haspopup="dialog" onClick={() => setLibraryOpen(true)}>
            {t("settings.appearance.browseThemes")}
          </Pill>
        </Row>
        <Row title={t("settings.appearance.matchT3")} desc={t("settings.appearance.matchT3Desc")}>
          <Switch checked={prefs.matchT3Theme} onChange={toggleMatchT3} label={t("settings.appearance.matchT3")} />
        </Row>
      </Group>

      <Group>
        {onAccentChange && (
          <Row title={t("settings.appearance.accentAria")} desc={t("settings.appearance.accentDesc")}>
            <Segmented label={t("settings.appearance.accentAria")} value={accent ?? "bot"} options={accentOptions} onChange={onAccentChange} />
          </Row>
        )}
        <Row title={t("settings.appearance.botTint")} desc={t("settings.appearance.botTintDesc")}>
          <Switch
            checked={prefs.perBotAccentTint}
            onChange={(perBotAccentTint) => commit((current) => ({ ...current, perBotAccentTint }))}
            label={t("settings.appearance.botTint")}
          />
        </Row>
      </Group>

      {deviceSettings}

      <Group title={t("settings.appearance.typography")}>
        <Row title={t("settings.appearance.interfaceFont")} desc={t("settings.appearance.interfaceFontDesc")}>
          <span className="appearance-controls">
            <Select label={t("settings.appearance.interfaceFont")} value={typography.sansFamily} options={fontOptions(sansOptions, typography.sansFamily, custom)} onChange={(sansFamily) => setTypography({ sansFamily })} />
            <Select label={t("settings.appearance.interfaceSize")} value={String(typography.uiFontSize)} options={sizeOptions("uiFontSize", typography.uiFontSize, px)} onChange={(size) => setTypography({ uiFontSize: Number(size) })} />
          </span>
        </Row>
        <Row title={t("settings.appearance.chatSize")} desc={t("settings.appearance.chatSizeDesc")}>
          <Select label={t("settings.appearance.chatSize")} value={String(typography.chatFontSize)} options={sizeOptions("chatFontSize", typography.chatFontSize, px)} onChange={(size) => setTypography({ chatFontSize: Number(size) })} />
        </Row>
        <Row title={t("settings.appearance.codeFont")} desc={t("settings.appearance.codeFontDesc")}>
          <span className="appearance-controls">
            <Select label={t("settings.appearance.codeFont")} value={typography.codeFamily} options={fontOptions(codeOptions, typography.codeFamily, custom)} onChange={(codeFamily) => setTypography({ codeFamily })} />
            <Select label={t("settings.appearance.codeSize")} value={String(typography.codeFontSize)} options={sizeOptions("codeFontSize", typography.codeFontSize, px)} onChange={(size) => setTypography({ codeFontSize: Number(size) })} />
          </span>
        </Row>
        <Row title={t("settings.appearance.composerFont")} desc={t("settings.appearance.composerFontDesc")}>
          <Select label={t("settings.appearance.composerFont")} value={typography.composerFamily} options={fontOptions(composerOptions, typography.composerFamily, custom)} onChange={(composerFamily) => setTypography({ composerFamily })} />
        </Row>
        <Row title={t("settings.appearance.compact")} desc={t("settings.appearance.compactDesc")}>
          <Switch
            checked={prefs.density === "compact"}
            onChange={(compact) => commit((current) => ({ ...current, density: compact ? "compact" : "comfortable" }))}
            label={t("settings.appearance.compact")}
          />
        </Row>
        {typographyModified && (
          <Row title={t("settings.appearance.resetTypography")} desc={t("settings.appearance.resetTypographyDesc")}>
            <Pill variant="soft" onClick={() => commit((current) => ({ ...current, typography: { ...DEFAULT_THEME_TYPOGRAPHY } }))}>
              {t("common.reset")}
            </Pill>
          </Row>
        )}
      </Group>

      <Group title={t("settings.appearance.advanced")}>
        <Row
          title={t("settings.appearance.customCss")}
          desc={prefs.customCss.trim() ? t("settings.appearance.customCssOn", { size: formatKb(cssBytes) }) : t("settings.appearance.customCssOff")}
        >
          <Pill variant="soft" aria-haspopup="dialog" onClick={() => setCssOpen(true)}>
            {t("settings.appearance.editCss")}
          </Pill>
        </Row>
      </Group>

      {libraryOpen && <ThemeLibraryDialog prefs={prefs} commit={commit} fetchImpl={fetchImpl} onClose={() => setLibraryOpen(false)} />}
      {cssOpen && <CustomCssDialog value={prefs.customCss} onSave={(customCss) => commit((current) => ({ ...current, customCss }))} onClose={() => setCssOpen(false)} />}
    </div>
  );
}

/** Sanitized Custom CSS editor (≤100 KB), applied live while typing and kept out of the main pane. */
function CustomCssDialog({ value, onSave, onClose }: { value: string; onSave: (css: string) => void; onClose: () => void }) {
  const t = useT();
  // The draft can run past 100 KB so the counter and rejection stay visible; only accepted CSS is saved.
  const [draft, setDraft] = useState(value);
  const analysis = useMemo(() => sanitizeCustomCss(draft, CUSTOM_CSS_MAX_BYTES), [draft]);
  const change = (next: string) => {
    setDraft(next);
    if (!sanitizeCustomCss(next, CUSTOM_CSS_MAX_BYTES).rejected) onSave(next);
  };
  return (
    <Modal onClose={onClose} title={t("settings.appearance.customCss")} className="custom-css-modal h-[min(600px,88vh)] w-[min(640px,94vw)]">
      <div className="flex min-h-0 flex-1 flex-col gap-3 p-4">
        <textarea
          aria-label={t("settings.appearance.customCss")}
          value={draft}
          onChange={(event) => change(event.target.value)}
          spellCheck={false}
          placeholder={"/* Safe overrides only */\n.chat-view .bubble { border-radius: 16px; }"}
          className="settings-input min-h-[220px] w-full flex-1 resize-none py-2 font-mono text-[12px] leading-5"
        />
        {analysis.violations.length > 0 && (
          <div role="alert" data-testid="custom-css-warnings" className="rounded-xl border border-danger/30 bg-danger/10 px-3 py-2 text-[12px] text-danger">
            <div className="mb-1 flex items-center gap-1.5 font-medium">
              <AlertTriangle size={14} aria-hidden="true" />
              <span>{analysis.rejected ? t("settings.appearance.customCssRejected") : t("settings.appearance.customCssStripped")}</span>
            </div>
            <ul className="list-disc space-y-0.5 pl-4">
              {analysis.violations.map((violation) => <li key={violation.code}>{violation.message}</li>)}
            </ul>
          </div>
        )}
        <div className="flex flex-wrap items-center gap-2 text-[12px] text-muted">
          <span className="min-w-0 flex-1">{t("settings.appearance.customCssHint")}</span>
          <span data-testid="custom-css-byte-counter" className={clsx("font-mono", analysis.rejected && "font-semibold text-danger")}>
            {formatKb(analysis.bytes)} / {formatKb(analysis.maxBytes)}
          </span>
        </div>
        <div className="flex justify-end gap-2">
          {draft && <Pill variant="ghost" onClick={() => change("")}>{t("common.clear")}</Pill>}
          <Pill variant="primary" onClick={onClose}>{t("common.done")}</Pill>
        </div>
      </div>
    </Modal>
  );
}
