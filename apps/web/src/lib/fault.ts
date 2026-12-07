// What a whole-screen fault says: a plain sentence a player can act on, with the raw error kept for anyone reporting
// it. A string is already a plain sentence (a screen that knows exactly why it cannot show); an ApiError is told by its
// status; a fetch that never reached the API (TypeError, as browsers throw it) is a connection failure.
import { ApiError } from "./api/source";

export type FaultCopy = { plain: string; detail: string | null };

export function faultCopy(error: unknown): FaultCopy {
  if (typeof error === "string") return { plain: error, detail: null };
  const detail = error instanceof Error ? error.message : String(error);
  if (error instanceof ApiError) {
    if (error.status === 404)
      return { plain: "That isn't on the chain: the link may be wrong or out of date.", detail };
    if (error.status >= 500)
      return { plain: "The Parallax API is having trouble. It usually recovers within a minute.", detail };
    return { plain: "The Parallax API refused this request.", detail };
  }
  if (error instanceof TypeError)
    return { plain: "Can't reach the Parallax API. Check your connection, then try again.", detail };
  return { plain: "Something broke on this screen. Trying again usually clears it.", detail };
}
