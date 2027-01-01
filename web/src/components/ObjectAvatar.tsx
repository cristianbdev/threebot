import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import clsx from "clsx";
import type { AvatarDefinition } from "open-bot-avatar";
import { mountAvatar, type AvatarOptions, type CanvasMaterial } from "open-bot-avatar/dom";
import type { AvatarOptions as LegacyOptions } from "open-bot-avatar-legacy/dom";
import { botColor, fillInk, nightFill, type AvatarState } from "../lib/character";
import { sleepInkPair } from "../../../shared/avatar-color.mts";
import { applyLegacySleepyEyes, isLegacyDefinition, isolateMaterialSubrect, legacyObjectMood, objectColors, objectLook, resolvedObjectColor } from "../lib/objectAvatars";
import { useApp } from "../store";
import { avatarMaterial, type AvatarMaterialName } from "../../../shared/avatar-material.mts";
import { ballMaterial } from "../lib/ballMaterial";
import { nightMaterial } from "../lib/nightMaterial";
import { shapeDefinition } from "../lib/shapeObjects";
import { useReducedMotion } from "./PetdexAvatar";
import "./object-avatar.css";

// Only roster and hero sizes animate. Below this, many live material paints in the phone roster
// can stall scrolling, so smaller objects keep their material as a still the renderer paints once.
const LIVE_FROM = 56;
/** Whether this browser can draw the materials at all. Asked once, and the context it takes is given back. */
let webgl2: boolean | undefined;
function drawsMaterials() {
  if (webgl2 === undefined) {
    const gl = document.createElement("canvas").getContext?.("webgl2");
    webgl2 = !!gl;
    gl?.getExtension("WEBGL_lose_context")?.loseContext();
  }
  return webgl2;
}
const EYE = "var(--bot-eye-bg, var(--bg-chat))";
type Finish = "fluffy" | "glass";
const materialCache = new Map<string, Promise<CanvasMaterial>>();
function cachedMaterial(key: string, load: () => Promise<CanvasMaterial>): Promise<CanvasMaterial> {
  let material = materialCache.get(key);
  if (!material) {
    // A custom colour dragged in the picker asks for a sky per step: the oldest go first.
    if (materialCache.size >= 32) for (const old of materialCache.keys()) if (old.includes(":")) { materialCache.delete(old); break; }
    materialCache.set(key, material = load().catch((error) => { materialCache.delete(key); throw error; }));
  }
  return material;
}
const baseMaterial = (name: Finish) => cachedMaterial(name, () => (name === "fluffy"
  ? import("open-bot-avatar/materials/fluffy").then(({ fluffy }) => fluffy)
  : import("open-bot-avatar/materials/glass").then(({ glass }) => glass)).then(isolateMaterialSubrect));
/** The finish, as a ball for the round avatars, and with its night sky in `night`'s colour for Threebot's own. */
const loadMaterial = (name: Finish, round: boolean, night?: string) => night ? cachedMaterial(`${name}:${night}`, () => baseMaterial(name).then((base) => nightMaterial(base, night)))
  : round ? cachedMaterial(`${name}-ball`, () => baseMaterial(name).then(ballMaterial)) : baseMaterial(name);

// Drawing an avatar is slow on a phone, so list-size ones take turns once the list is on screen.
let turns = Promise.resolve();
const nextTurn = () => turns = turns.then(() => new Promise<void>((resolve) => setTimeout(resolve)));

export function ObjectAvatar({ definition, color, size, state, material, night = false, standIn, still = false }: { definition: AvatarDefinition; color?: string; size: number; state: AvatarState; material?: AvatarMaterialName; /** Threebot's own avatar: the material wears its night sky. */ night?: boolean; /** The avatar's own flat drawing, shown until the material has painted, or for good if it can't. */ standIn?: ReactNode; still?: boolean }) {
  const host = useRef<HTMLSpanElement>(null);
  const avatar = useRef<{ refresh: () => void; destroy: () => void } | null>(null);
  const legacy = isLegacyDefinition(definition);
  const requested = legacy ? "flat" : avatarMaterial(material);
  const fill = botColor(color), sky = night ? nightFill(fill) : undefined, round = definition === shapeDefinition("ball");
  const hasStandIn = !!standIn;
  const [loaded, setLoaded] = useState<{ name: Finish; round: boolean; renderer: CanvasMaterial } | null>(null);
  useEffect(() => {
    if (requested === "flat" || (hasStandIn && !drawsMaterials())) return;
    let current = true;
    void loadMaterial(requested, round, sky).then((renderer) => {
      if (current) setLoaded({ name: requested, round, renderer });
    }).catch(() => { /* Keep the flat avatar if the optional chunk could not load. */ });
    return () => { current = false; };
  }, [requested, round, sky, hasStandIn]);
  const finish = loaded?.name === requested && loaded.round === round ? loaded.renderer : "flat";
  const reduced = useReducedMotion();
  const animate = !still && !reduced;
  const live = !still && size >= LIVE_FROM;
  const legacySleepy = legacy && (state === "sleeping" || state === "drowsy");
  const [hadTurn, setHadTurn] = useState(false);
  const inTurn = live || hadTurn, ready = inTurn && !(hasStandIn && finish === "flat");
  const [painted, setPainted] = useState(false);
  useEffect(() => {
    if (!hasStandIn) return;
    const observer = new MutationObserver(() => setPainted(!!host.current?.childElementCount));
    observer.observe(host.current!, { childList: true });
    return () => observer.disconnect();
  }, [hasStandIn]);
  useEffect(() => {
    if (inTurn) return;
    let current = true;
    void nextTurn().then(() => { if (current) setHadTurn(true); });
    return () => { current = false; };
  }, [inTurn]);
  // A live canvas reads CSS colors itself every frame, so it follows the theme. A still one is painted
  // once and needs hex, resolved against the current theme.
  // Eyes are painted in the page colour, or in one derived from the fill when that would vanish into it.
  const ink = night ? null : fillInk(fill), eye = night ? "#ffffff" : ink?.eye ?? EYE;
  const colors = () => live ? { color: fill, eyeColor: finish === "flat" ? eye : resolvedObjectColor(host.current!, eye) } : objectColors(host.current!, fill, eye);
  const options = (): AvatarOptions => ({ definition, ...colors(), ...objectLook(state), material: finish, still: !live, reducedMotion: reduced, followPointer: live && state !== "sleeping", label: "" });
  const latest = useRef({ state, definition, fill, eye, options });
  latest.current = { state, definition, fill, eye, options };

  useLayoutEffect(() => {
    if (!ready) return;
    const element = host.current!;
    let disposed = false;
    if (legacySleepy) {
      // Legacy 0.2 has no sleeping/drowsy mood and runs wide-awake idle animation when live.
      // Render a static SVG with reshaped sleepy/closed eyes and let CSS handle gentle breathing.
      void import("open-bot-avatar-legacy").then(({ renderAvatarSvg }) => {
        if (disposed) return;
        const paintLegacySleepy = () => {
          const current = latest.current;
          if (current.state !== "sleeping" && current.state !== "drowsy") return;
          const sleeping = current.state === "sleeping";
          const svg = renderAvatarSvg(current.definition, {
            ...objectColors(element, current.fill, current.eye),
            motion: "idle",
            view: { yaw: 0, pitch: sleeping ? -0.16 : -0.08 },
            gaze: { x: 0, y: sleeping ? 0.45 : 0.35 },
            reducedMotion: true,
          });
          element.innerHTML = applyLegacySleepyEyes(svg, current.state);
          element.setAttribute("aria-hidden", "true");
        };
        paintLegacySleepy();
        avatar.current = { refresh: paintLegacySleepy, destroy: () => { element.textContent = ""; } };
      }).catch(() => { /* The optional compatibility renderer can be unavailable offline. */ });
    } else if (legacy) {
      const originalOptions = (): LegacyOptions => {
        const current = latest.current.options();
        const mood = legacyObjectMood(latest.current.state);
        return { definition: current.definition, color: current.color, eyeColor: current.eyeColor, mood, still: current.still, reducedMotion: current.reducedMotion, followPointer: current.followPointer, label: current.label };
      };
      void import("open-bot-avatar-legacy/dom").then(({ mountAvatar: mountLegacy }) => {
        if (disposed) return;
        const mounted = mountLegacy(element, originalOptions());
        avatar.current = { refresh: () => mounted.update(originalOptions()), destroy: () => mounted.destroy() };
      }).catch(() => { /* The optional compatibility renderer can be unavailable offline. */ });
    } else {
      const mounted = mountAvatar(element, latest.current.options());
      avatar.current = { refresh: () => mounted.update(latest.current.options()), destroy: () => mounted.destroy() };
    }
    return () => {
      disposed = true;
      avatar.current?.destroy();
      avatar.current = null;
    };
  }, [legacy, legacySleepy, live, ready]);
  const theme = useApp((s) => s.settings?.theme);
  const palette = useApp((s) => s.settings?.palette);
  useLayoutEffect(() => {
    avatar.current?.refresh();
    // Resolve theme-dependent colors after App applies the theme, including OS theme changes.
    let frame = 0;
    const refresh = () => { cancelAnimationFrame(frame); frame = requestAnimationFrame(() => avatar.current?.refresh()); };
    refresh();
    const systemTheme = theme === "system" && (!live || finish !== "flat" || legacySleepy) ? window.matchMedia?.("(prefers-color-scheme: dark)") : null;
    systemTheme?.addEventListener("change", refresh);
    return () => { cancelAnimationFrame(frame); systemTheme?.removeEventListener("change", refresh); };
  }, [definition, color, state, finish, live, reduced, legacySleepy, theme, palette]);

  // The renderer draws no outline, so a fill that blends into the page gets one as a tight shadow.
  const outline = ink?.edge ? { filter: `drop-shadow(0 0 0.6px ${ink.edge}) drop-shadow(0 0 0.6px ${ink.edge})` } : undefined;
  const cssBreath = animate && (!live || legacySleepy);
  const sleeping = state === "sleeping";
  const drowsy = state === "drowsy";
  const sleepInk = sleepInkPair(fill);
  return <span className="relative block size-full" data-object-state={state} data-object-motion={animate ? "live" : "still"}>
    <span
      className={clsx(
        "object-avatar-body relative block size-full",
        sleeping && "object-avatar-sleeping",
        drowsy && "object-avatar-drowsy",
        sleeping && cssBreath && "object-avatar-sleeping-live",
        drowsy && cssBreath && "object-avatar-drowsy-live",
      )}
      style={outline}
    >
      <span ref={host} className="peer block size-full" />
      {standIn ? !painted && <span className="absolute inset-0">{standIn}</span> : !live && <svg viewBox="0 0 100 100" className="absolute inset-0 hidden size-full peer-empty:block" aria-hidden="true"><path d={definition.body.path} style={{ fill }} /></svg>}
    </span>
    {sleeping && (
      <svg
        // The basic shapes fill more of the box than most objects do, so their Zzz starts further out.
        viewBox={standIn ? "-30 15 125 125" : "0 0 100 100"}
        className={clsx("object-avatar-zzz pointer-events-none absolute inset-0 size-full overflow-visible", animate && "object-avatar-zzz-live")}
        data-sleep-indicator="zzz"
        aria-hidden="true"
      >
        <path d="M60 28H68L60 37H68" fill="none" stroke={sleepInk} strokeWidth={3.2} strokeLinecap="round" strokeLinejoin="round" opacity={0.95} />
        <path d="M70 17H80L70 28H80" fill="none" stroke={sleepInk} strokeWidth={3.6} strokeLinecap="round" strokeLinejoin="round" opacity={0.88} />
        <path d="M82 7H93L82 19H93" fill="none" stroke={sleepInk} strokeWidth={4} strokeLinecap="round" strokeLinejoin="round" opacity={0.82} />
      </svg>
    )}
  </span>;
}
