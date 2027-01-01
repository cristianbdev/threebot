// Threebot's own avatar (server/avatar-t3.mts) is a night sky drawn in violet. In any other colour
// the whole scene is re-dyed: the clouds take the Bot's colour, and the sky behind them goes darker
// and leans toward indigo, or toward red for warm colours, the way shadows do. Shared by the web app,
// the gateway and the material renderer; the Mac app has the same maths in QuickComposeNight.swift.
import { NAMED_COLORS, normalizeHex, parseHex, toHex } from "./avatar-color.mts";

/** The original artwork's colour. */
export const NIGHT_COLOR = NAMED_COLORS.purple;
const ORIGINAL = new Set([NAMED_COLORS.purple, NAMED_COLORS.violet].map(hex => hex.toLowerCase()));
/** Lightness and chroma of the artwork's cloud crests, and lightness of its darkest sky. */
const CLOUD = { l: 0.55, c: 0.17 }, SKY = 0.2;
const INDIGO = 285;

type Oklch = { l: number; c: number; h: number };
const clamp = (n: number, min: number, max: number) => Math.max(min, Math.min(max, n));

function toOklch(hex: string): Oklch {
  const [r, g, b] = parseHex(hex).map(v => { const s = v / 255; return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4; });
  const x = Math.cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b);
  const y = Math.cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b);
  const z = Math.cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b);
  const a = 1.9779984951 * x - 2.428592205 * y + 0.4505937099 * z, k = 0.0259040371 * x + 0.7827717662 * y - 0.808675766 * z;
  return { l: 0.2104542553 * x + 0.793617785 * y - 0.0040720468 * z, c: Math.hypot(a, k), h: (Math.atan2(k, a) * 180 / Math.PI + 360) % 360 };
}

/** The colour as sRGB, losing chroma until it fits. */
function fromOklch({ l, c, h }: Oklch): string {
  const angle = h * Math.PI / 180;
  for (let chroma = c; ; chroma = Math.max(0, chroma - 0.004)) {
    const a = chroma * Math.cos(angle), k = chroma * Math.sin(angle);
    const x = (l + 0.3963377774 * a + 0.2158037573 * k) ** 3, y = (l - 0.1055613458 * a - 0.0638541728 * k) ** 3, z = (l - 0.0894841775 * a - 1.291485548 * k) ** 3;
    const rgb = [4.0767416621 * x - 3.3077115913 * y + 0.2309699292 * z, -1.2684380046 * x + 2.6097574011 * y - 0.3413193965 * z, -0.0041960863 * x - 0.7034186147 * y + 1.707614701 * z];
    if (chroma > 0 && rgb.some(v => v < -0.0005 || v > 1.0005)) continue;
    const [r, g, b] = rgb.map(v => { const s = clamp(v, 0, 1); return 255 * (s <= 0.0031308 ? 12.92 * s : 1.055 * s ** (1 / 2.4) - 0.055); });
    return toHex([r, g, b]);
  }
}

/** Re-dyes a colour of the original artwork for a Bot's fill. The artwork's own violet returns it untouched. */
export function nightTint(fill: string): (color: string) => string {
  const hex = normalizeHex(fill) ?? NIGHT_COLOR.toLowerCase();
  if (ORIGINAL.has(hex)) return color => color;
  const dye = toOklch(hex);
  // Grey has no hue to speak of: a trace of indigo keeps it a night.
  const grey = dye.c < 0.02, hue = grey ? INDIGO : dye.h, strength = grey ? 0.014 : dye.c;
  // White eyes sit on the sky, so it stays dark enough for them under the palest fill.
  const cloud = clamp(dye.l, 0.36, 0.9), sky = clamp(cloud - 0.27, 0.17, 0.44);
  const lean = clamp(((INDIGO - hue + 540) % 360) - 180, -22, 22);
  return color => {
    const art = toOklch(color);
    const depth = clamp((CLOUD.l - art.l) / (CLOUD.l - SKY), 0, 1);
    // Starlight stays starlight, with a breath of the colour.
    if (art.l > 0.8) return fromOklch({ l: art.l, c: art.c * strength / CLOUD.c, h: hue });
    const l = art.l >= CLOUD.l ? cloud + (art.l - CLOUD.l) * Math.min(0.6, (0.97 - cloud) / (0.8 - CLOUD.l)) : cloud - (cloud - sky) * (CLOUD.l - art.l) / (CLOUD.l - SKY);
    return fromOklch({ l: Math.max(0.08, l), c: strength * (1 - 0.18 * depth), h: (hue + lean * depth + 360) % 360 });
  };
}
