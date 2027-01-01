import type { CanvasMaterial } from "open-bot-avatar/dom";

// The renderer gives an outline depth by inflating it into a slab at most 30 units deep, so a circle
// comes out as a thick coin. The round avatars are balls: these hand the materials a true sphere.
export type Body = Extract<Parameters<CanvasMaterial["render"]>[0], { parts: unknown }>;
export type View = Parameters<CanvasMaterial["render"]>[1];

/** How much of a small turn a ball leaves out. Its eyes ride as far out as it is wide, so the same turn carries them further than on a slab. */
const STEADY = 0.45;
const balls = new Map<string, Body>();

/** The round body as a sphere. `lathe` turns its outline about the vertical axis, which glass draws smoothest; fur takes it as one big fillet. */
export function ballBody(body: Body, lathe: boolean): Body {
  const [part] = body.parts, { bounds } = part;
  const radius = (bounds.maxX - bounds.minX) / 2, cx = (bounds.minX + bounds.maxX) / 2, cy = (bounds.minY + bounds.maxY) / 2;
  const key = `${lathe}:${radius}:${cx}:${cy}`;
  let ball = balls.get(key);
  if (!ball) {
    const height = (x: number, y: number) => Math.sqrt(Math.max(0, radius ** 2 - (x - cx) ** 2 - (y - cy) ** 2));
    const eyePlanes = body.eyePlanes.map(({ x, y }) => {
      const z = height(x, y) || 1;
      return { x, y, z, dzdx: (cx - x) / z, dzdy: (cy - y) / z };
    }) as Body["eyePlanes"];
    ball = {
      ...body, eyePlanes, eyeZ: [radius, radius],
      parts: [{ ...part, kind: lathe ? "revolve-y" : "inflate", axis: lathe ? cx : undefined, thickness: 2 * radius, depth: 2 * radius, rxy: radius, rz: radius, height }],
    };
    balls.set(key, ball);
  }
  return ball;
}

/** The view a ball is drawn in: small turns are eased, and a full spin still comes all the way round. */
export function ballView(view: View): View {
  const ease = (sin: number, cos: number) => Math.atan2(sin, cos) - STEADY * sin;
  const yaw = ease(view.sY, view.cY), pitch = ease(view.sP, view.cP);
  const cY = Math.cos(yaw), cP = Math.cos(pitch);
  return { cY, sY: Math.sin(yaw), cP, sP: Math.sin(pitch), facing: cY * cP };
}

/** `base` for the round avatars. */
export function ballMaterial(base: CanvasMaterial): CanvasMaterial {
  return {
    ...base,
    id: `${base.id}-ball`,
    // A state's marks (thinking dots) have no eyes and keep their own shape.
    render: (shape, view, look, scale) => "parts" in shape && look.eyes.length ? base.render(ballBody(shape, base.id === "glass"), ballView(view), look, scale) : base.render(shape, view, look, scale),
  };
}
