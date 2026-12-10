# Themes & Customizability

Make Threebot feel like your own workspace: install themes from Open VSX, import any VS Code Theme JSON, write up to 100 KB of sanitized custom CSS, tune typography and density, tint chats per Bot, or sync with T3 Code's theme.

Open **Settings → Appearance** on desktop or mobile to configure all visual options. The pane is a short list of grouped rows — **Theme**, **Accent**, **This device**, **Typography**, and **Advanced** — and changes apply live with zero page reload.

## Built-In Modes & Match T3 Code Theme

- **Theme:** One **System / Light / Dark** control. System follows your OS appearance automatically.
- **Color theme:** One picker lists the built-in palettes and every theme you've installed from Open VSX or imported from VS Code.
- **Match T3 Code theme:** Turn on **Match T3 Code theme** to mirror the theme, appearance, and fonts you already use in T3 Code, keeping side-by-side Bot chats and T3 threads visually seamless.

## Open VSX Theme Browser

Browse and install community color themes straight from the **Open VSX Registry**: in **Settings → Appearance**, click **Browse or import themes…** and stay on the **Open VSX** tab.

1. Search by theme name or style (dark, light, high-contrast, pastel, retro, monochrome).
2. Each result shows its background and accent swatch and whether it's light or dark.
3. Click **Install** to save the theme locally and apply it. It then appears in the **Color theme** picker and on the **Installed** tab, where you can remove it.

Installed Open VSX themes are cached locally so Threebot remains **100% offline-capable** and never depends on Open VSX at startup.

## VS Code Theme JSON Import

Already love a custom VS Code or Cursor theme? Import it directly:

1. In **Settings → Appearance**, click **Browse or import themes…** and open the **VS Code file** tab.
2. Drop a `.json` or `.jsonc` VS Code color theme file, choose one, or paste its JSON and click **Import**.
3. Threebot maps standard VS Code theme keys (`editor.background`, `sideBar.background`, `panel.background`, `editor.foreground`, `focusBorder`, `button.background`, `badge.background`, and `tokenColors`) onto Threebot's CSS design tokens and code-block highlighting.
4. The theme applies right away; switch back to any built-in palette from the **Color theme** picker.

## Sanitized Custom CSS (up to 100 KB)

For deep visual customization, **Settings → Appearance → Advanced → Custom CSS** opens an editor that accepts up to **100 KB** of custom CSS rules, applied as you type.

### What You Can Customize

- Override Threebot CSS variables (`--bg`, `--surface`, `--fg`, `--muted`, `--accent`, bubble radii, spacing).
- Style message bubbles, code blocks, sidebar width/contrast, or compact tool rows.
- Add `@media` rules to customize desktop and phone layouts independently.

### Security & Sanitization Guardrails

Before applying custom CSS to the document, Threebot sanitizes it to prevent CSS-based exfiltration or script injection:

- Blocks untrusted remote `@import` rules and `url(...)` data exfiltration tricks.
- Strips `javascript:`, `vbscript:`, legacy IE `expression()`, `-moz-binding`, and HTML tag breakout sequences (`</style>`).
- Enforces the **100 KB** size cap cleanly.

If a custom rule ever makes controls hard to read, open **Settings → Appearance → Advanced → Custom CSS** and click **Clear**.

## Typography & Density

Fine-tune reading comfort for your screen with compact rows in **Settings → Appearance → Typography**:

- **Interface font** and size for navigation, labels, and chat text.
- **Chat text size** for messages from you and your Bots.
- **Code font** and size for inline code, code blocks, and terminal output.
- **Composer font** for the message box.
- **Compact layout** for tighter rows and message spacing. **Reset** returns to the default fonts and sizes.

## Per-Bot Accent Tinting

Every Bot has its own color (`color` in `.bot/bot.json` — one of the named palette colors or any `#rrggbb` hex value).

- Choose **Accent → Bot color** to use the active Bot's color for buttons and highlights, or **Black** for a neutral accent.
- Turn on **Tint with Bot color** to also wash the chat header in that Bot's color.
- Makes switching between Bots (for example, Engineering, Finance, and Home) immediately obvious at a glance without sacrificing theme contrast.
