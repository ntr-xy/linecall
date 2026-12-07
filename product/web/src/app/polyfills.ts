// web3.js v1 and Anchor expect Node's Buffer as a global; it must exist before any Solana module is evaluated, so
// main.tsx imports this first and loads everything else dynamically after it.
import { Buffer } from "buffer";

globalThis.Buffer ??= Buffer;
