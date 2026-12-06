import { useEffect, useState } from "react";

export type VisualViewportRect = { height: number; top: number };

/**
 * The visible viewport (on-screen keyboard included) for full-window panels, so a panel keeps its
 * header and composer in view. `null` when the browser reports no visual viewport.
 */
export function useVisualViewport(enabled = true): VisualViewportRect | null {
  const [viewport, setViewport] = useState<VisualViewportRect | null>(null);
  useEffect(() => {
    const visual = window.visualViewport;
    if (!enabled || !visual) return;
    const update = () => setViewport({ height: visual.height, top: visual.offsetTop });
    update();
    visual.addEventListener("resize", update);
    visual.addEventListener("scroll", update);
    return () => { visual.removeEventListener("resize", update); visual.removeEventListener("scroll", update); };
  }, [enabled]);
  return viewport;
}
