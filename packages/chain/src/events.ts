// The oracle's and the adapter's events, from a fetched transaction. Both programs emit every event with Anchor's
// `emit_cpi!`: a self-CPI whose data is Anchor's event tag (`EVENT_IX_TAG_LE`), the event's discriminator and its Borsh
// fields, and whose only account is the program's event authority (pda.ts), which only that program can sign for. So
// events are read from the transaction's inner instructions, never from its logs (which whatever runs first can
// truncate), and only from a successful transaction: a failed one changed nothing, yet its inner instructions still
// record the events of the instructions that ran before it failed.
//
// Decoded events are normalized as accounts are (accounts.ts), the oracle's stored source locators as SourceLocators
// (source.ts). Nothing our programs emitted is skipped silently: an event of theirs that does not decode exactly (its
// data must be the event's encoding byte for byte, nothing cut and nothing left over), or a transaction whose inner
// instructions cannot be read in full, throws EventDecodeError.

import type { Coder, IdlEvents } from "@anchor-lang/core";
import { base58 } from "@scure/base";
import type { PublicKey } from "@solana/web3.js";
import { normalize, type Normalized } from "./accounts";
import { EVENT_IX_TAG } from "./constants";
import { oraclePda, pmammPda } from "./pda";
import { ORACLE_PROGRAM_ID, oracleProgram, PMAMM_PROGRAM_ID, pmammProgram, type Oracle, type Pmamm } from "./programs";
import { withSources, type WithSources } from "./source";

type OracleRawEvents = IdlEvents<Oracle>;
type PmammRawEvents = IdlEvents<Pmamm>;

/**
 * Where an event is in its transaction. `(signature, position)` is the event's identity: `position` is its index among
 * the transaction's events (`TransactionEvents`' `events`), in execution order. `instruction` is the index of the
 * top-level instruction whose inner instructions hold it (the meta's `innerInstructions[].index`), to attribute events
 * to the instruction that emitted them; one instruction can emit several.
 */
export type EventLocation = { position: number; instruction: number };

/** Every oracle event's data by event name (camelCase, as in the IDL client). */
export type OracleEvents = { [K in keyof OracleRawEvents]: WithSources<Normalized<OracleRawEvents[K]>> };
export type OracleEventName = keyof OracleEvents & string;
export type OracleEvent = {
  [K in OracleEventName]: { program: "oracle"; name: K; data: OracleEvents[K] } & EventLocation;
}[OracleEventName];

/** Every adapter event's data by event name. */
export type PmammEvents = { [K in keyof PmammRawEvents]: Normalized<PmammRawEvents[K]> };
export type PmammEventName = keyof PmammEvents & string;
export type PmammEvent = {
  [K in PmammEventName]: { program: "pmamm"; name: K; data: PmammEvents[K] } & EventLocation;
}[PmammEventName];

/** An event of the oracle or the adapter, by its program, with its place in the transaction. */
export type ProgramEvent = OracleEvent | PmammEvent;

/**
 * A transaction as fetched with `getTransaction(signature, { maxSupportedTransactionVersion: 0 })` (web3.js's
 * VersionedTransactionResponse fits): its message's own account keys and address-table lookups, and its meta's error,
 * inner instructions (data in base58) and the addresses its lookups loaded.
 */
export type FetchedTransaction = {
  transaction: {
    message: {
      staticAccountKeys: readonly PublicKey[];
      addressTableLookups: readonly { writableIndexes: readonly number[]; readonlyIndexes: readonly number[] }[];
    };
  };
  meta: {
    err: unknown;
    innerInstructions?:
      | readonly {
          index: number;
          instructions: readonly {
            programIdIndex: number;
            accounts: readonly number[];
            data: string;
            /** Its CPI stack height, when recorded (ChainHistory's transactions carry it). */
            stackHeight?: number | null;
          }[];
        }[]
      | null;
    loadedAddresses?: { writable: readonly PublicKey[]; readonly: readonly PublicKey[] } | undefined;
  } | null;
};

/**
 * What a transaction says: `failed` (it changed nothing, so it has no events, whatever its inner instructions hold;
 * `err` is its error), or `ok` with the events our programs emitted, in order.
 */
export type TransactionEvents = { status: "failed"; err: unknown } | { status: "ok"; events: ProgramEvent[] };

export class EventDecodeError extends Error {
  override name = "EventDecodeError";
}

type Emitter = {
  program: ProgramEvent["program"];
  id: PublicKey;
  authority: PublicKey;
  coder: Pick<Coder, "events" | "types">;
  /** Each event's discriminator by name. */
  discriminators: ReadonlyMap<string, readonly number[]>;
  finish: (name: string, data: unknown) => unknown;
};

const EMITTERS: readonly Emitter[] = [
  {
    program: "oracle",
    id: ORACLE_PROGRAM_ID,
    authority: oraclePda.eventAuthority(),
    coder: oracleProgram.coder,
    discriminators: new Map(oracleProgram.idl.events.map((e) => [e.name, e.discriminator])),
    finish: (name, data) => withSources(name, normalize(data)),
  },
  {
    program: "pmamm",
    id: PMAMM_PROGRAM_ID,
    authority: pmammPda.eventAuthority(),
    coder: pmammProgram.coder,
    discriminators: new Map(pmammProgram.idl.events.map((e) => [e.name, e.discriminator])),
    finish: (_, data) => normalize(data),
  },
];

/**
 * The transaction's account keys as its instructions index them: the message's own, then the addresses its lookups
 * loaded (writable, then read-only), which a v0 transaction's meta must give in full. Throws EventDecodeError when it
 * does not (or there is no meta).
 */
export function transactionAccountKeys(tx: FetchedTransaction): readonly PublicKey[] {
  if (tx.meta === null) throw new EventDecodeError("the transaction has no meta: its outcome is unknown");
  const { staticAccountKeys, addressTableLookups } = tx.transaction.message;
  const writable = addressTableLookups.reduce((n, l) => n + l.writableIndexes.length, 0);
  const readonly = addressTableLookups.reduce((n, l) => n + l.readonlyIndexes.length, 0);
  const addresses = tx.meta.loadedAddresses ?? { writable: [], readonly: [] };
  if (addresses.writable.length !== writable || addresses.readonly.length !== readonly)
    throw new EventDecodeError(
      `the meta loads ${addresses.writable.length} + ${addresses.readonly.length} addresses for lookups of ` +
        `${writable} + ${readonly}`,
    );
  return [...staticAccountKeys, ...addresses.writable, ...addresses.readonly];
}

const startsWith = (data: Uint8Array, prefix: Uint8Array) =>
  data.length >= prefix.length && prefix.every((b, i) => data[i] === b);

/**
 * One of our programs' events from an inner instruction's data after the event tag. Anchor's decoder reads the fields
 * it expects and ignores whatever follows them, so the body must also be exactly what the decoded event encodes to:
 * its discriminator then its fields, re-encoded by the program's coder, byte for byte.
 */
function decodeEvent(emitter: Emitter, body: Uint8Array, location: EventLocation): ProgramEvent {
  let decoded: { name: string; data: unknown } | null;
  try {
    decoded = emitter.coder.events.decode(Buffer.from(body).toString("base64"));
    if (decoded === null) throw new Error("no event of the IDL has this discriminator");
    const discriminator = emitter.discriminators.get(decoded.name);
    if (discriminator === undefined) throw new Error(`no discriminator for the event ${decoded.name}`);
    const exact = Buffer.concat([Buffer.from(discriminator), emitter.coder.types.encode(decoded.name, decoded.data)]);
    if (!exact.equals(body))
      throw new Error(`${body.length} bytes are not the ${exact.length} of the ${decoded.name} they decode to`);
    return {
      program: emitter.program,
      name: decoded.name,
      data: emitter.finish(decoded.name, decoded.data),
      ...location,
    } as ProgramEvent;
  } catch (e) {
    throw new EventDecodeError(`not an event of the ${emitter.program} program: ${(e as Error).message}`, { cause: e });
  }
}

/**
 * The events of `tx`: `failed` if it failed; otherwise every event the oracle and the adapter emitted in it, in
 * execution order, each with its position and the top-level instruction that emitted it (EventLocation). An inner instruction is one of our events when it is a call of the oracle or the adapter whose data
 * starts with Anchor's event tag; then its only account must be that program's event authority and the rest of its
 * data one of that program's events (EventDecodeError otherwise: only the program can sign for its authority, so such
 * an instruction in a successful transaction is the program's own). Inner instructions of any other program, and
 * calls of ours that are not events, are not events. Throws EventDecodeError, too, when the transaction cannot be read
 * in full: no meta, no inner instructions recorded, lookups whose loaded addresses are missing, or an index past its
 * account keys.
 */
export function transactionEvents(tx: FetchedTransaction): TransactionEvents {
  const meta = tx.meta;
  if (meta === null) throw new EventDecodeError("the transaction has no meta: its outcome is unknown");
  if (meta.err === undefined) throw new EventDecodeError("the transaction's meta has no error field");
  if (meta.err !== null) return { status: "failed", err: meta.err };
  if (!meta.innerInstructions) throw new EventDecodeError("the transaction's inner instructions were not recorded");
  const keys = transactionAccountKeys(tx);
  const key = (index: number) => {
    const k = keys[index];
    if (k === undefined) throw new EventDecodeError(`account index ${index} past the ${keys.length} account keys`);
    return k;
  };
  const events: ProgramEvent[] = [];
  const byInstruction = [...meta.innerInstructions].sort((x, y) => x.index - y.index);
  for (const { index: instruction, instructions } of byInstruction)
    for (const ix of instructions) {
      const program = key(ix.programIdIndex);
      const emitter = EMITTERS.find((e) => e.id.equals(program));
      if (emitter === undefined) continue;
      let data: Uint8Array;
      try {
        data = base58.decode(ix.data);
      } catch (e) {
        throw new EventDecodeError(`inner instruction data is not base58: ${(e as Error).message}`, { cause: e });
      }
      if (!startsWith(data, EVENT_IX_TAG)) continue;
      const accounts = ix.accounts.map(key);
      if (accounts.length !== 1 || !accounts[0]!.equals(emitter.authority))
        throw new EventDecodeError(
          `a ${emitter.program} event whose accounts are not its event authority: ` +
            accounts.map((a) => a.toBase58()).join(", "),
        );
      events.push(decodeEvent(emitter, data.subarray(EVENT_IX_TAG.length), { position: events.length, instruction }));
    }
  return { status: "ok", events };
}
