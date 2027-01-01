import type { CanvasMaterial, MaterialImage, MaterialLook } from "open-bot-avatar/dom";
import { createCharacter } from "./character";

// Threebot's own avatar in fluffy or glass. The material renders a grey ball, whose light and texture
// are then laid over the night sky's artwork: clouds and stars dyed into the fur, or held in the glass.
const ART = 512, FACE = 114.27;
/** The artwork is drawn out to this far from its centre, past the ball's edge. */
const BLEED = 155;
/** How far the sky may slide as the ball turns before its edge would show, in the ball's radius. */
const SLIDE = 0.2;

/** The avatar's still sky for a fill, without eyes and outline, as a square bitmap. */
async function paintSky(fill: string) {
  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  const character = createCharacter(svg, { shape: "t3", state: "idle", fill, size: ART });
  character.holdFrame();
  const { body, eyes } = character.parts();
  for (const eye of eyes) eye.remove();
  svg.querySelector("[data-avatar-skin]")!.removeAttribute("clip-path");
  svg.querySelector('[data-layer="rim"]')!.remove();
  const side = BLEED * 2, start = FACE - BLEED;
  for (const light of svg.querySelectorAll("[data-avatar-skin] > rect")) for (const [name, value] of Object.entries({ x: start, y: start, width: side, height: side })) light.setAttribute(name, String(value));
  body.setAttribute("d", `M${start} ${start}h${side}v${side}h${-side}Z`);
  svg.setAttribute("viewBox", `${start} ${start} ${side} ${side}`);
  svg.setAttribute("xmlns", "http://www.w3.org/2000/svg");
  const image = new Image();
  image.src = `data:image/svg+xml,${encodeURIComponent(new XMLSerializer().serializeToString(svg))}`;
  character.destroy();
  await image.decode();
  const canvas = document.createElement("canvas");
  canvas.width = canvas.height = ART;
  canvas.getContext("2d")!.drawImage(image, 0, 0, ART, ART);
  return canvas;
}

/** An eye in the look the state gives it. Fur rounds a tall one off, as the material's own socket does. */
function paintEye(ctx: CanvasRenderingContext2D, mark: MaterialLook["eyes"][number]["mark"], furry: boolean) {
  ctx.beginPath();
  if (mark.shape === "pill") {
    const { x, y, width, height, radius } = mark;
    if (furry) ctx.ellipse(x + width / 2, y + height / 2, width / 2, Math.min(height, Math.max(width, height * 0.76)) / 2, 0, 0, Math.PI * 2);
    else ctx.roundRect(x, y, width, height, radius);
    ctx.fill();
  } else if (mark.shape === "arc") { ctx.lineCap = "round"; ctx.lineWidth = mark.strokeWidth; ctx.stroke(new Path2D(mark.d)); }
  else ctx.fill(new Path2D(mark.d));
}

const layer = () => document.createElement("canvas").getContext("2d")!;

/** `base` wearing the night sky dyed in `fill`. */
export async function nightMaterial(base: CanvasMaterial, fill: string): Promise<CanvasMaterial> {
  const sky = await paintSky(fill), furry = base.id === "fluffy";
  const scene = layer(), mask = layer();
  const copy = (to: CanvasRenderingContext2D, image: MaterialImage, operation: GlobalCompositeOperation) => {
    to.globalCompositeOperation = operation;
    to.drawImage(image.canvas, image.x, image.y, image.size, image.size, 0, 0, image.size, image.size);
  };
  return {
    ...base,
    id: `${base.id}-night-${fill}`,
    render(shape, view, look, scale) {
      // A state's marks (thinking dots) have no face to wear the sky.
      if (!("parts" in shape) || !look.eyes.length) return base.render(shape, view, look, scale);
      const image = base.render(shape, view, furry ? { ...look, color: "#7e7e88" } : { ...look, color: "#ffffff", eyes: [] }, scale);
      if (!image) return null;
      const { size, radius } = image, unit = size / (2 * radius), face = (shape.bounds.maxX - shape.bounds.minX) / 2;
      for (const { canvas } of [scene, mask]) if (canvas.width !== size) canvas.width = canvas.height = size;
      // The sky turns with the ball, as far as it reaches.
      const slide = (turn: number) => Math.max(-SLIDE, Math.min(SLIDE, turn * 0.5)) * face, reach = face * BLEED / FACE;
      scene.setTransform(1, 0, 0, 1, 0, 0);
      scene.globalAlpha = 1;
      scene.globalCompositeOperation = "copy";
      scene.drawImage(sky, (radius - reach + slide(view.sY)) * unit, (radius - reach + slide(-view.cY * view.sP)) * unit, reach * 2 * unit, reach * 2 * unit);
      copy(scene, image, "hard-light");
      // Glass is see-through (about a quarter opaque): laid over itself 8 times it is the outline the sky sits in, still smooth at its edge.
      copy(mask, image, "copy");
      if (!furry) for (let i = 0; i < 3; i++) { mask.globalCompositeOperation = "source-over"; mask.drawImage(mask.canvas, 0, 0); }
      scene.globalCompositeOperation = "destination-in";
      scene.drawImage(mask.canvas, 0, 0);
      // White eyes last, over the light: they are the one part of the avatar that is never dyed.
      scene.globalCompositeOperation = "source-atop";
      scene.fillStyle = scene.strokeStyle = "#ffffff";
      const depths = (shape as unknown as { eyeZ?: number[] }).eyeZ ?? [];
      if (view.facing > 0) look.eyes.forEach(({ mark, dx, dy }, i) => {
        // An eye lies on a plane at its own depth in the face; this is that plane seen from the view, in pixels.
        const x = dx - image.cx, y = dy - image.cy, z = depths[i] ?? 0;
        scene.setTransform(unit * view.cY, unit * view.sY * view.sP, 0, unit * view.cP, unit * (radius + view.cY * x + view.sY * z), unit * (radius + view.sY * view.sP * x + view.cP * y - view.cY * view.sP * z));
        paintEye(scene, mark, furry);
      });
      return { ...image, canvas: scene.canvas, x: 0, y: 0 };
    },
  };
}
