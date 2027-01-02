// The real characters on the public landing page.
// [data-live-ball] is the T3 ball: click it for its next state.
// [data-bot] is any Bot face: data-shape, data-color and data-state pick how it looks,
// data-material ("fluffy" or "glass") adds a finish, and changing data-state later changes its mood. The page script calls
// window.threebotMount(root) after it adds new faces. With reduced motion the faces hold still.
import { COLORS, createCharacter, type AvatarState } from "../lib/character";
import type { Dressed } from "./materials";

// Only states where the whole ball stays on screen. The folded ones shrink it to a dot.
// Each with its name as the page's language has it (scripts/landing-i18n.mts reads and fills these).
const strings = (window as unknown as { threebotI18n?: { strings: Record<string, string> } }).threebotI18n?.strings;
const tr = (key: string, english: string) => strings?.[key] ?? english;
const STATES: [AvatarState, string][] = [
  ["sleeping", tr("ball.sleeping", "sleeping")],
  ["angry", tr("ball.angry", "angry")],
  ["happy", tr("ball.happy", "happy")],
  ["surprised", tr("ball.surprised", "surprised")],
  ["laughing", tr("ball.laughing", "laughing")],
  ["humming", tr("ball.humming", "humming")],
  ["scared", tr("ball.scared", "scared")],
  ["curious", tr("ball.curious", "curious")],
  ["proud", tr("ball.proud", "proud")],
  ["suspicious", tr("ball.suspicious", "suspicious")],
  ["excited", tr("ball.excited", "excited")],
  ["sad", tr("ball.sad", "sad")],
];
type Face = { element: HTMLElement; character: ReturnType<typeof createCharacter>; visible: boolean; undress?: () => void };
const faces: Face[] = [];
// With reduced motion every face still appears, drawn once as a still frame.
const still = matchMedia("(prefers-reduced-motion: reduce)").matches;
const mounted = new WeakSet<HTMLElement>();
/** Under this, fur and glass are finer than the pixels that would show them: the app's own limit. */
const MATERIAL_FROM = 20;
let webgl2: boolean | undefined;
function drawsMaterials() {
  if (webgl2 === undefined) {
    const gl = document.createElement("canvas").getContext("webgl2");
    webgl2 = !!gl;
    gl?.getExtension("WEBGL_lose_context")?.loseContext();
  }
  return webgl2;
}

/** Puts the material over the flat face, which stays underneath until the first paint, and for good if it can't be drawn. */
function dressWhenSeen(face: Face, shape: string, fill: string, finish: "fluffy" | "glass") {
  const { element } = face;
  new IntersectionObserver(async ([entry], observer) => {
    if (!entry.isIntersecting || element.clientWidth < MATERIAL_FROM) return;
    observer.disconnect();
    if (!drawsMaterials()) return;
    const host = document.createElement("span");
    host.className = "skin";
    try {
      const { dress } = await import("./materials");
      if (!element.isConnected) return;
      element.append(host);
      const state = () => (element.dataset.state ?? "idle") as AvatarState;
      const dressed: Dressed = await dress(host, { shape, fill, finish, state: state(), size: element.clientWidth, still });
      const mood = new MutationObserver(() => dressed.setState(state()));
      mood.observe(element, { attributeFilter: ["data-state"] });
      face.undress = () => { mood.disconnect(); dressed.destroy(); };
      element.classList.add("is-dressed");
    } catch { host.remove(); }
  }, { rootMargin: "300px" }).observe(element);
}

const seen = new IntersectionObserver((entries) => {
  for (const entry of entries) {
    const face = faces.find(({ element }) => element === entry.target);
    if (face) face.visible = entry.isIntersecting;
  }
});

function mount(element: HTMLElement) {
  if (mounted.has(element)) return;
  mounted.add(element);
  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  svg.setAttribute("aria-hidden", "true");
  element.append(svg);
  const ball = element.hasAttribute("data-live-ball");
  const shape = ball ? "t3" : element.dataset.shape ?? "ball";
  const color = element.dataset.color ?? "purple";
  const state = (element.dataset.state ?? "idle") as AvatarState;
  const character = createCharacter(svg, { shape, state, fill: COLORS[color] ?? color, size: element.clientWidth || 24 });
  if (still) character.holdFrame();
  element.classList.add("is-live");
  if (ball) {
    let next = 0;
    element.addEventListener("click", () => {
      const [state, name] = STATES[next++ % STATES.length];
      character.setState(state);
      if (still) character.holdFrame();
      else element.animate([{ transform: "scale(1)" }, { transform: "scale(1.12, .9)" }, { transform: "scale(.96, 1.05)" }, { transform: "scale(1)" }], { duration: 420, easing: "ease-out" });
      const hint = element.parentElement?.querySelector<HTMLElement>("[data-ball-state]");
      if (hint) hint.textContent = name;
    });
  }
  new MutationObserver(() => { character.setState(element.dataset.state ?? "idle"); if (still) character.holdFrame(); }).observe(element, { attributeFilter: ["data-state"] });
  new ResizeObserver(() => { if (element.clientWidth) { character.setSize(element.clientWidth); if (still) character.holdFrame(); } }).observe(element);
  const face: Face = { element, character, visible: true };
  faces.push(face);
  seen.observe(element);
  const finish = element.dataset.material;
  if (finish === "fluffy" || finish === "glass") dressWhenSeen(face, shape, COLORS[color] ?? color, finish);
}

/** Lets go of faces the page script removed or replaced. */
function sweep() {
  for (let i = faces.length - 1; i >= 0; i--) {
    const face = faces[i];
    if (face.element.isConnected) continue;
    face.character.destroy(); face.undress?.(); seen.unobserve(face.element); faces.splice(i, 1);
  }
}
function mountAll(root: ParentNode = document) {
  sweep();
  root.querySelectorAll<HTMLElement>("[data-live-ball], [data-bot]").forEach(mount);
}

(window as unknown as { threebotMount: typeof mountAll }).threebotMount = mountAll;
mountAll();

if (!still) {
  addEventListener("pointermove", (event) => {
    if (event.pointerType === "touch") return;
    for (const { character, visible } of faces) if (visible) character.setGazeTarget({ x: event.clientX, y: event.clientY });
  }, { passive: true });
  let last = performance.now();
  const frame = (now: number) => {
    const seconds = Math.min((now - last) / 1000, 0.05);
    last = now;
    sweep();
    for (const face of faces) if (face.visible && !face.undress) face.character.step(seconds);
    requestAnimationFrame(frame);
  };
  requestAnimationFrame(frame);
}
