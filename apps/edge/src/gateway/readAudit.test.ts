import { expect, it, vi } from "vitest";
import { startRecordingTelemetry } from "@azx-pbc/telemetry/testing";
import { ATTR_REASON, INSTR_GATEWAY_AUDIT_DROPS } from "@azx-pbc/shared/telemetry";
import { ReadAuditBuffer, type AuditRow } from "./readAudit.js";

const read: AuditRow = {
  appId: "one",
  env: "prod",
  userOid: "anon",
  userName: null,
  userEmail: null,
  userKind: "anon",
  capability: "data",
  model: "user.get",
  inputTokens: 0,
  outputTokens: 0,
  outcome: "ok",
};

it("flushes by age with original timestamps and separates RLS partitions", async () => {
  vi.useFakeTimers();
  try {
    const insert = vi.fn<(rows: AuditRow[]) => Promise<void>>().mockResolvedValue(undefined);
    const buffer = new ReadAuditBuffer(insert);
    const time = new Date();
    buffer.enqueue(read);
    buffer.enqueue({ ...read, env: "dev" });
    buffer.enqueue({ ...read, appId: "two" });
    await vi.advanceTimersByTimeAsync(999);
    expect(insert).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(insert).toHaveBeenCalledTimes(3);
    expect(insert.mock.calls[0]?.[0]).toEqual([{ ...read, createdAt: time }]);
    await buffer.close();
  } finally {
    vi.useRealTimers();
  }
});

it("bounds queued and active events, counts losses and drains after failure", async () => {
  const recording = startRecordingTelemetry();
  try {
    const insert = vi
      .fn<(rows: AuditRow[]) => Promise<void>>()
      .mockResolvedValue(undefined)
      .mockRejectedValueOnce(new Error("offline"));
    const buffer = new ReadAuditBuffer(insert);
    for (let i = 0; i < 1001; i++) buffer.enqueue(read);
    expect(insert).toHaveBeenCalledTimes(1);
    await buffer.close();
    expect(insert).toHaveBeenCalledTimes(10);
    const losses = (await recording.metrics()).filter(
      (point) => point.name === INSTR_GATEWAY_AUDIT_DROPS,
    );
    expect(losses).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ attributes: { [ATTR_REASON]: "capacity" }, value: 1 }),
        expect.objectContaining({ attributes: { [ATTR_REASON]: "insert_failed" }, value: 100 }),
      ]),
    );
  } finally {
    await recording.restore();
  }
});
