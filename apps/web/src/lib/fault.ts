// What a whole-screen fault says: a plain sentence a player can act on, chosen by the failure's cause, with the raw
// error kept for anyone reporting it. A string is already a plain sentence (a screen that knows exactly why it cannot
// show). Causes are typed where they arise: ApiUnreachable (the API client got no response), ApiError (the API
// answered with a failure), BuildNotConfigured (a missing VITE_* setting). Anything else is said without a guess.
import { ApiError, ApiUnreachable } from "./api/source";
import { BuildNotConfigured } from "./build-config";

export type FaultCopy = { plain: string; detail: string | null };

export function faultCopy(error: unknown): FaultCopy {
  if (typeof error === "string") return { plain: error, detail: null };
  const detail = error instanceof Error ? error.message : String(error);
  if (error instanceof ApiUnreachable)
    return { plain: "Can't reach the Parallax API. Check your connection, then try again.", detail };
  if (error instanceof ApiError) {
    if (error.status === 404) return { plain: "Not found: the link may be wrong or out of date.", detail };
    if (error.status >= 500)
      return { plain: "The Parallax API is having trouble. It usually recovers within a minute.", detail };
    return { plain: "The Parallax API refused this request.", detail };
  }
  if (error instanceof BuildNotConfigured)
    return { plain: "This build of the app is missing a setting, so it can't start.", detail };
  return { plain: "Something on this screen failed.", detail };
}
