// Fluffy and glass Bots for the landing page, drawn by the same renderer as in the app
// (web/src/components/ObjectAvatar.tsx). ball.ts loads this only when a face asks for a material
// and the browser has WebGL 2; until it has painted, the flat face stays.
import { mountAvatar, type AvatarOptions, type CanvasMaterial } from "open-bot-avatar/dom";
import { fluffy } from "open-bot-avatar/materials/fluffy";
import { glass } from "open-bot-avatar/materials/glass";
import { ballMaterial } from "../lib/ballMaterial";
import { fillInk, nightFill, type AvatarState } from "../lib/character";
import { nightMaterial } from "../lib/nightMaterial";
import { isolateMaterialSubrect, objectLook } from "../lib/objectAvatars";
import { shapeDefinition } from "../lib/shapeObjects";

/** As in the app: smaller faces keep their material as one still picture. */
const LIVE_FROM = 40;
const base = { fluffy: isolateMaterialSubrect(fluffy), glass: isolateMaterialSubrect(glass) };
const cache = new Map<string, Promise<CanvasMaterial>>();

function material(name: keyof typeof base, shape: string, fill: string): Promise<CanvasMaterial> {
  const key = shape === "t3" ? `${name}:${nightFill(fill)}` : shape === "ball" ? `${name}-ball` : name;
  let made = cache.get(key);
  if (!made) cache.set(key, made = shape === "t3" ? nightMaterial(base[name], nightFill(fill)) : Promise.resolve(shape === "ball" ? ballMaterial(base[name]) : base[name]));
  return made;
}

export type Dressed = { setState(state: AvatarState): void; destroy(): void };

/** Draws the face in its material over `host`. */
export async function dress(host: HTMLElement, props: { shape: string; fill: string; finish: keyof typeof base; state: AvatarState; size: number; still: boolean }): Promise<Dressed> {
  const { shape, fill, finish, size, still } = props;
  const look = (state: AvatarState): Partial<AvatarOptions> => ({ ...objectLook(state), followPointer: state !== "sleeping" });
  const avatar = mountAvatar(host, {
    definition: shapeDefinition(shape), color: fill, eyeColor: shape === "t3" ? "#ffffff" : fillInk(fill)?.eye ?? "#0c0a14",
    material: await material(finish, shape, fill), still: still || size < LIVE_FROM, label: "", ...look(props.state),
  });
  return { setState: (state) => avatar.update(look(state)), destroy: () => avatar.destroy() };
}
