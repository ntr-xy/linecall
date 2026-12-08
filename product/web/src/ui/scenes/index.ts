// Line drawings of the cameras' views, by feed name: what the CRT shows in place of the live picture when a player asks
// where the line is (LineView). Each is traced from minutes the verifiers counted by scripts/scene.ts (never drawn by
// hand), and loaded only when a player first asks for it. A feed without one has no LINE switch.

/** A camera's view traced (scripts/scene.ts): three layers of filled paths in the frame's 1600×900. */
export type SceneData = {
  feed: string;
  /** What it was traced from: the median of one frame of each of `rounds` counted minutes of the feed under `spec`
   *  (a verifier's archive of the segments it counted), the first at `from` and the last at `to` (ISO times). */
  spec: string;
  rounds: number;
  from: string;
  to: string;
  /** potrace draws y up: this places its paths in the frame. */
  transform: string;
  /** Buildings, trees, poles: the strong edges of everything but the road paint. */
  structure: string;
  /** The road paint: lane lines, arrows, crosswalks. */
  paint: string;
  /** The paint of the landmarks the line is named by (cabs.ts `lineAt`). */
  landmarks: string;
};

/** Loads a camera's traced view. */
export type Scene = () => Promise<SceneData>;

const SCENES: Record<string, Scene> = {
  "tokyo-yasukuni": () => import("./tokyo-yasukuni.json").then((m) => m.default),
};

export const sceneOf = (feedName: string): Scene | null => SCENES[feedName] ?? null;
