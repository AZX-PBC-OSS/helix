import { EventEmitter } from "node:events";
import type { FastifyReply } from "fastify";
import { describe, expect, it } from "vitest";
import { abortOnClientGone } from "./clientGone.js";

function fakeReply(opts: { destroyed?: boolean; writableEnded?: boolean } = {}): {
  reply: FastifyReply;
  raw: EventEmitter & { destroyed: boolean; writableEnded: boolean };
} {
  const raw = Object.assign(new EventEmitter(), {
    destroyed: opts.destroyed ?? false,
    writableEnded: opts.writableEnded ?? false,
  });
  return { reply: { raw } as unknown as FastifyReply, raw };
}

describe("abortOnClientGone", () => {
  it("returns an already-aborted signal when the response stream is already destroyed", () => {
    const { reply, raw } = fakeReply({ destroyed: true, writableEnded: false });
    const signal = abortOnClientGone(reply);
    expect(signal.aborted).toBe(true);
    expect(raw.listenerCount("close")).toBe(0);
  });

  it("aborts when the response closes before ending and releases the listener", () => {
    const { reply, raw } = fakeReply();
    const signal = abortOnClientGone(reply);
    expect(signal.aborted).toBe(false);
    expect(raw.listenerCount("close")).toBe(1);
    raw.emit("close");
    expect(signal.aborted).toBe(true);
    expect(raw.listenerCount("close")).toBe(0);
  });

  it("does not abort when the response closes after writableEnded", () => {
    const { reply, raw } = fakeReply();
    const signal = abortOnClientGone(reply);
    raw.writableEnded = true;
    raw.emit("close");
    expect(signal.aborted).toBe(false);
  });
});
