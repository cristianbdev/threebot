import type { CanvasMaterial, MaterialImage, MaterialLook } from "open-bot-avatar/dom";
import { ballBody, ballView, type View } from "./ballMaterial";
import { createCharacter } from "./character";

// Threebot's own avatar in fluffy or glass. The material renders a grey ball, whose light and texture
// are then laid over the night sky's artwork: clouds and stars dyed into the fur, or held in the glass.
const ART = 1024, FACE = 114.27;
/** The artwork is drawn out to this far from its centre, past the ball's edge, so there is sky round the side when it turns. */
const BLEED = 155;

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

// The artwork goes round the ball the way a peel does: distance from the face's middle runs along the
// surface, so clouds near the edge foreshorten and turn out of sight. Half of it is left as a plain
// projection, which keeps the middle from swelling.
const WRAP_VERTEX = `#version 300 es
out vec2 at;
uniform float span;
void main() { vec2 corner = vec2(gl_VertexID == 1 ? 3. : -1., gl_VertexID == 2 ? 3. : -1.); at = vec2(corner.x, -corner.y) * span; gl_Position = vec4(corner, 0., 1.); }`;
const WRAP_FRAGMENT = `#version 300 es
precision highp float;
in vec2 at;
out vec4 color;
uniform sampler2D sky;
uniform mat3 view;
void main() {
  // Fur stands out past the ball and carries the edge's colour.
  float r = length(at);
  vec3 seen = r < .999 ? vec3(at, sqrt(1. - r * r)) : vec3(at / r * .999, .045);
  vec3 point = seen * view;
  float away = acos(clamp(point.z, -1., 1.)), reach = .92 * mix(sin(away), away, .5);
  color = vec4(texture(sky, .5 + point.xy / max(length(point.xy), 1e-4) * min(reach / ${(2 * BLEED / FACE).toFixed(4)}, .498)).rgb, 1.);
}`;

type Wrap = (sky: HTMLCanvasElement, view: View, size: number, span: number) => HTMLCanvasElement | null;
let wrapper: Wrap | null = null;
/** Draws a sky round a ball that fills 1/`span` of a `size` square. One WebGL context for every avatar on the page. */
function createWrap(): Wrap {
  const canvas = document.createElement("canvas"), gl = canvas.getContext("webgl2", { antialias: false, premultipliedAlpha: false });
  if (!gl) throw new Error("WebGL2 is unavailable");
  const program = gl.createProgram();
  for (const [type, source] of [[gl.VERTEX_SHADER, WRAP_VERTEX], [gl.FRAGMENT_SHADER, WRAP_FRAGMENT]] as const) {
    const shader = gl.createShader(type)!;
    gl.shaderSource(shader, source);
    gl.compileShader(shader);
    gl.attachShader(program, shader);
  }
  gl.linkProgram(program);
  if (!gl.getProgramParameter(program, gl.LINK_STATUS) && !gl.isContextLost()) throw new Error(gl.getProgramInfoLog(program) ?? "The sky shader did not link");
  gl.useProgram(program);
  const viewAt = gl.getUniformLocation(program, "view"), spanAt = gl.getUniformLocation(program, "span");
  const textures = new Map<HTMLCanvasElement, WebGLTexture>();
  return (sky, view, size, span) => {
    if (gl.isContextLost()) { wrapper = null; return null; }
    let texture = textures.get(sky);
    if (!texture) {
      // As many skies as the materials that use them, oldest out first.
      if (textures.size >= 16) { const [oldest, old] = textures.entries().next().value!; gl.deleteTexture(old); textures.delete(oldest); }
      textures.set(sky, texture = gl.createTexture());
      gl.bindTexture(gl.TEXTURE_2D, texture);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, sky);
      gl.generateMipmap(gl.TEXTURE_2D);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    }
    if (canvas.width !== size) canvas.width = canvas.height = size;
    gl.viewport(0, 0, size, size);
    gl.bindTexture(gl.TEXTURE_2D, texture);
    gl.uniform1f(spanAt, span);
    gl.uniformMatrix3fv(viewAt, false, [view.cY, view.sY * view.sP, -view.sY * view.cP, 0, view.cP, view.sP, view.sY, -view.cY * view.sP, view.facing]);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
    return canvas;
  };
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

/** `base` as a ball wearing the night sky dyed in `fill`. */
export async function nightMaterial(base: CanvasMaterial, fill: string): Promise<CanvasMaterial> {
  const sky = await paintSky(fill), furry = base.id === "fluffy";
  const scene = document.createElement("canvas").getContext("2d")!;
  const lay = (image: MaterialImage, operation: GlobalCompositeOperation, strength = 1) => {
    scene.globalCompositeOperation = operation;
    scene.globalAlpha = strength;
    scene.drawImage(image.canvas, image.x, image.y, image.size, image.size, 0, 0, image.size, image.size);
    scene.globalAlpha = 1;
  };
  return {
    ...base,
    id: `${base.id}-night-${fill}`,
    render(shape, turned, look, scale) {
      // A state's marks (thinking dots) have no face to wear the sky.
      if (!("parts" in shape) || !look.eyes.length) return base.render(shape, turned, look, scale);
      const ball = ballBody(shape, !furry), view = ballView(turned);
      const image = base.render(ball, view, furry ? { ...look, color: "#7e7e88" } : { ...look, color: "#ffffff", eyes: [] }, scale);
      if (!image) return null;
      const { size, radius } = image, unit = size / (2 * radius), face = ball.parts[0].rxy;
      const worn = (wrapper ??= createWrap())(sky, view, size, radius / face);
      if (!worn) return null;
      if (scene.canvas.width !== size) scene.canvas.width = scene.canvas.height = size;
      scene.setTransform(1, 0, 0, 1, 0, 0);
      scene.globalCompositeOperation = "copy";
      scene.drawImage(worn, 0, 0);
      if (furry) {
        lay(image, "hard-light");
        lay(image, "destination-in");
      } else {
        // Softly, or the glow in the glass bleaches the clouds; then its reflections again, which are meant to be white.
        lay(image, "soft-light");
        lay(image, "hard-light", 0.5);
        // Glass is see-through and has no outline to cut by, but a ball's is a circle.
        scene.globalCompositeOperation = "destination-in";
        scene.beginPath();
        scene.arc(size / 2, size / 2, face * unit, 0, Math.PI * 2);
        scene.fill();
      }
      // White eyes last, over the light: they are the one part of the avatar that is never dyed.
      scene.globalCompositeOperation = "source-atop";
      scene.fillStyle = scene.strokeStyle = "#ffffff";
      if (view.facing > 0) look.eyes.forEach(({ mark, dx, dy }, i) => {
        // An eye lies on the plane that touches the ball behind it; this is that plane seen from the view, in pixels.
        const plane = ball.eyePlanes[i], ex = plane.x + dx - image.cx, ey = plane.y + dy - image.cy, ez = Math.sqrt(Math.max(1, face ** 2 - ex ** 2 - ey ** 2));
        const sx = -ex / ez, sy = -ey / ez, x = dx - image.cx, y = dy - image.cy, z = ez - sx * ex - sy * ey;
        // Depth on the plane at a mark's own (u, v) is z + sx·(u + x) + sy·(v + y).
        const a = view.cY + view.sY * sx, c = view.sY * sy, b = view.sP * (view.sY - view.cY * sx), d = view.cP - view.cY * view.sP * sy;
        scene.setTransform(unit * a, unit * b, unit * c, unit * d, unit * (radius + a * x + c * y + view.sY * z), unit * (radius + b * x + d * y - view.cY * view.sP * z));
        paintEye(scene, mark, furry);
      });
      return { ...image, canvas: scene.canvas, x: 0, y: 0 };
    },
  };
}
