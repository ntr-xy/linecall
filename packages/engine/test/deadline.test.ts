// The read's deadline owns every promise it races: whatever the deadline and the work do, the outcome is the work's
// or ReadTimedOut, and nothing is left to reject unhandled (an unhandled rejection would end the CLI with 1, not 75).

import { afterEach, beforeEach, expect, test } from "bun:test";
import { Deadline } from "../src/deadline";
import { ReadTimedOut } from "../src/errors";

let unhandled: unknown[] = [];
const record = (e: unknown) => unhandled.push(e);
beforeEach(() => {
  unhandled = [];
  process.on("unhandledRejection", record);
});
afterEach(() => {
  process.off("unhandledRejection", record);
});
const settle = () => Bun.sleep(50);

test("an expired deadline: ReadTimedOut, and the work's rejection is not left unhandled", async () => {
  const expired = new Deadline(Date.now() - 1);
  await expect(expired.race(Promise.reject(new Error("fetch failed")), "fetching")).rejects.toThrow(ReadTimedOut);
  await expect(
    expired.race(
      Bun.sleep(10).then(() => Promise.reject(new Error("late"))),
      "fetching",
    ),
  ).rejects.toThrow(ReadTimedOut);
  await expect(expired.race(Promise.resolve(1), "fetching")).rejects.toThrow(ReadTimedOut);
  await settle();
  expect(unhandled).toEqual([]);
});

test("a deadline that passes during the work: ReadTimedOut, the work's later rejection handled", async () => {
  const work = Bun.sleep(30).then(() => Promise.reject(new Error("killed")));
  await expect(Deadline.after(5).race(work, "decoding")).rejects.toThrow(/decoding did not finish/);
  await settle();
  expect(unhandled).toEqual([]);
});

test("before the deadline, the work's own outcome", async () => {
  await expect(Deadline.after(1000).race(Promise.resolve(7), "x")).resolves.toBe(7);
  await expect(Deadline.after(1000).race(Promise.reject(new Error("own")), "x")).rejects.toThrow("own");
});

/** An iterator whose next() settles only after `nextMs` (rejecting), and whose return() rejects. */
const stuck = (nextMs: number): AsyncIterable<number> => ({
  [Symbol.asyncIterator]: () => ({
    next: () => Bun.sleep(nextMs).then(() => Promise.reject(new Error("producer killed"))),
    return: () => Promise.reject(new Error("cleanup failed")),
  }),
});

test("each: a producer stuck past the deadline ends with ReadTimedOut; its cleanup's rejection is not unhandled", async () => {
  const consume = async () => {
    for await (const _ of Deadline.after(10).each(stuck(40), "the detection decode"));
  };
  await expect(consume()).rejects.toThrow(ReadTimedOut);
  await settle();
  expect(unhandled).toEqual([]);
});

test("each: a consumer that stops early sees the producer's cleanup failure", async () => {
  const items: AsyncIterable<number> = {
    [Symbol.asyncIterator]: () => ({
      next: async () => ({ done: false, value: 1 }),
      return: () => Promise.reject(new Error("cleanup failed")),
    }),
  };
  const consume = async () => {
    for await (const _ of Deadline.after(1000).each(items, "x")) break;
  };
  await expect(consume()).rejects.toThrow("cleanup failed");
  await settle();
  expect(unhandled).toEqual([]);
});
