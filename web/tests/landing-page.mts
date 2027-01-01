// threebot.dev's pages as visitors get them, for the site tests. The home page in the other languages isn't checked in:
// the deploy writes it from the English page (scripts/landing-i18n.mts), and so does this.
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { LANDING_LOCALES, landingSource, renderLandingPage } from '../../scripts/landing-i18n.mts';

const site = fileURLToPath(new URL('../public/welcome/', import.meta.url));
const built = new Map<string, string>();

/** A file under welcome/. The home page comes without its translation markers; `ja/index.html` and the like are built here. */
export function readPage(file: string): string {
  const locale = LANDING_LOCALES.find(({ code }) => file === `${code}/index.html`)?.code;
  if (!locale) {
    const text = readFileSync(site + file, 'utf8');
    return file === 'index.html' ? text.replace(/ data-i18n(?:-[a-z-]+)?="[^"]*"/g, '') : text;
  }
  if (!built.has(locale)) built.set(locale, renderLandingPage(landingSource(), locale));
  return built.get(locale)!;
}

/** How wide a search result shows a text: a Chinese, Japanese or Korean character takes the room of two Latin ones. */
export const columns = (text: string): number =>
  [...text].reduce((sum, char) => sum + (/[\u1100-\u115f\u2e80-\ua4cf\uac00-\ud7a3\uf900-\ufaff\ufe30-\ufe6f\uff00-\uff60\uffe0-\uffe6]/.test(char) ? 2 : 1), 0);
