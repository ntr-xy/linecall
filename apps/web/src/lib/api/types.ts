// The API's response types, taken from the very zod schemas the API validates and documents its responses with
// (type-only: nothing from the API is bundled). A field the API changes breaks the web app's typecheck, not its users.
import type { z } from "zod";
import type * as S from "@parallax/api/src/schemas";

export type Feed = z.output<typeof S.Feed>;
export type Phase = z.output<typeof S.Phase>;
export type Outcome = z.output<typeof S.Outcome>;
export type RoundSummary = z.output<typeof S.RoundSummary>;
export type RoundDetail = z.output<typeof S.RoundDetail>;
export type Commit = z.output<typeof S.CommitView>;
export type Tx = z.output<typeof S.Tx>;
export type Market = z.output<typeof S.Market>;
export type Quote = z.output<typeof S.Quote>;
export type Trade = z.output<typeof S.Trade>;
export type SwapDirection = z.output<typeof S.SWAP_DIRECTION>;
export type LeaderboardEntry = z.output<typeof S.LeaderboardEntry>;
export type Wallet = z.output<typeof S.Wallet>;
export type Stats = z.output<typeof S.Stats>;
export type StoredReading = z.output<typeof S.StoredReading>;
export type Health = z.output<typeof S.Health>;
export type Eligibility = z.output<typeof S.Eligibility>;
export type DripStatus = z.output<typeof S.DripStatus>;
export type DripResult = z.output<typeof S.DripResult>;
export type ErrorBody = z.output<typeof S.ErrorBody>;
