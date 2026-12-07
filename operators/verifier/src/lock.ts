// The machine-wide inference semaphore: an exclusive flock(2) on one file, shared by every verifier process on the
// machine, so only one `parallax read` runs at a time. The kernel releases the lock when the holder closes the file
// or dies, so a crashed verifier can never leave it held.

import { dlopen, FFIType } from "bun:ffi";
import { closeSync, mkdirSync, openSync } from "node:fs";
import { dirname } from "node:path";

const LOCK_EX = 2;
const LOCK_NB = 4;
const EWOULDBLOCK_RESULT = -1;

const libc = dlopen(process.platform === "darwin" ? "libSystem.B.dylib" : "libc.so.6", {
  flock: { args: [FFIType.i32, FFIType.i32], returns: FFIType.i32 },
});

export type Held = { release(): void };

export class MachineLock {
  constructor(
    readonly path: string,
    readonly pollMs = 500,
  ) {}

  /** Takes the lock without blocking; null if another process holds it. */
  tryAcquire(): Held | null {
    mkdirSync(dirname(this.path), { recursive: true });
    const fd = openSync(this.path, "a");
    if (libc.symbols.flock(fd, LOCK_EX | LOCK_NB) === EWOULDBLOCK_RESULT) {
      closeSync(fd);
      return null;
    }
    let held = true;
    return {
      release: () => {
        if (held) closeSync(fd);
        held = false;
      },
    };
  }

  /** Waits for the lock until `deadlineMs` (epoch ms); null if it is still held then. Polls, so the event loop runs. */
  async acquire(deadlineMs: number): Promise<Held | null> {
    for (;;) {
      const held = this.tryAcquire();
      if (held) return held;
      if (Date.now() + this.pollMs > deadlineMs) return null;
      await Bun.sleep(this.pollMs);
    }
  }
}
