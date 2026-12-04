// Candidate tracker rule (under review, not in any spec): a birth joins the vehicle it overlaps only when its own
// position cannot tell it apart from that vehicle: its anchor is inside the band, or on the opposite side of the line
// from the vehicle's current known side. A birth on the same side as the vehicle stays a vehicle of its own.
//   bun packages/engine/scripts/evaluate.ts --rule packages/engine/scripts/candidates/join-when-indistinguishable.ts
import type { JoinCandidate } from "../../src/line-crossing";

export default (c: JoinCandidate): boolean => c.birthSide === 0 || c.birthSide === -c.vehicleSide;
