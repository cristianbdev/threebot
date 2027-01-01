import type { AvatarDefinition } from "open-bot-avatar";
import { silhouettePath } from "../../../server/character.mts";
import { avatarShape } from "./character";

// The basic shapes and Threebot's own avatar as geometry, so the fluffy and glass materials can
// render them like any object. Flat ones stay with the character engine and its richer motion.
const RADIUS = 42;
const made = new Map<string, AvatarDefinition>();

/** The engine's silhouette with its resting eyes, in the object renderer's 100-unit box. */
export function shapeDefinition(shape: string): AvatarDefinition {
  const name = shape === "t3" ? "ball" : avatarShape(shape);
  let definition = made.get(name);
  if (!definition) {
    const { d, scale, shift } = silhouettePath(name, { radius: RADIUS });
    // Eyes sit 30 units either side of centre and 8 above it on a face 114.27 units in radius.
    definition = { version: 1, id: `shape-${name}`, name, body: { path: d }, eyes: { x: 50, y: 50 + (shift - 0.07) * scale, spacing: 0.525 * scale, scale: 1.8 * Math.min(1, scale / RADIUS) } };
    made.set(name, definition);
  }
  return definition;
}
