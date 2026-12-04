// The oracle's events, from a transaction's logs. Anchor's `emit!` logs an event as "Program data: <base64>"
// (discriminator, then Borsh) while the oracle is the executing program; the IDL's coder decodes it, normalized as
// accounts are (accounts.ts) and with stored source locators as SourceLocators (source.ts).
//
// Attribution follows the runtime's invoke/success stack, so another program's data lines in the same transaction are
// never read as the oracle's. Nothing is skipped silently: an oracle data line that does not decode, or a truncated
// log (whose missing lines may hold events), throws.

import type { IdlEvents } from "@anchor-lang/core";
import { normalize, type Normalized } from "./accounts";
import { ORACLE_PROGRAM_ID, oracleProgram, type Oracle } from "./programs";
import { withSources, type WithSources } from "./source";

type OracleRawEvents = IdlEvents<Oracle>;

/** Every oracle event's data by event name (camelCase, as in the IDL client). */
export type OracleEvents = { [K in keyof OracleRawEvents]: WithSources<Normalized<OracleRawEvents[K]>> };
export type OracleEventName = keyof OracleEvents & string;
export type OracleEvent = { [K in OracleEventName]: { name: K; data: OracleEvents[K] } }[OracleEventName];

export class EventDecodeError extends Error {
  override name = "EventDecodeError";
}

const INVOKE = /^Program (\w{32,44}) invoke \[\d+\]$/;
const EXIT = /^Program (\w{32,44}) (?:success|failed)/;
const DATA = "Program data: ";

/** The oracle's events in `logs` (a transaction's log messages), in the order it emitted them. */
export function oracleEvents(logs: readonly string[]): OracleEvent[] {
  const oracle = ORACLE_PROGRAM_ID.toBase58();
  const stack: string[] = [];
  const events: OracleEvent[] = [];
  for (const line of logs) {
    if (line === "Log truncated") throw new EventDecodeError("the log is truncated: events may be missing");
    const invoke = INVOKE.exec(line);
    if (invoke) {
      stack.push(invoke[1]!);
      continue;
    }
    const exit = EXIT.exec(line);
    if (exit) {
      if (stack.pop() !== exit[1]) throw new EventDecodeError(`unbalanced log: ${line}`);
      continue;
    }
    if (!line.startsWith(DATA) || stack.at(-1) !== oracle) continue;
    const decoded = oracleProgram.coder.events.decode(line.slice(DATA.length));
    if (decoded === null) throw new EventDecodeError(`not an oracle event: ${line}`);
    const name = decoded.name as OracleEventName;
    events.push({ name, data: withSources(name, normalize(decoded.data)) } as OracleEvent);
  }
  return events;
}
