import { getHeapStatistics } from "node:v8";
import { expect, it } from "vitest";
import { startRecordingTelemetry } from "@azx-pbc/telemetry/testing";
import {
  INSTR_EDGE_LOOP_DELAY_MAX_MS,
  INSTR_EDGE_HEAP_USED_BYTES,
  INSTR_EDGE_HEAP_LIMIT_BYTES,
} from "@azx-pbc/shared/telemetry";
import { startRuntimeMetrics } from "./runtimeMetrics.js";

it("samples per-process delay and heap gauges only while running", async () => {
  const recording = startRecordingTelemetry();
  const stop = startRuntimeMetrics();
  try {
    await expect
      .poll(
        async () =>
          (await recording.metrics()).find((p) => p.name === INSTR_EDGE_LOOP_DELAY_MAX_MS)?.value ??
          0,
      )
      .toBeGreaterThan(0);
    const points = await recording.metrics();
    const used = points.find((p) => p.name === INSTR_EDGE_HEAP_USED_BYTES);
    expect(used?.value).toBeGreaterThan(0);
    expect(used?.attributes).toEqual({});
    expect(points.find((p) => p.name === INSTR_EDGE_HEAP_LIMIT_BYTES)?.value).toBe(
      getHeapStatistics().heap_size_limit,
    );
  } finally {
    stop();
    await recording.restore();
  }
});

it("detaches callbacks when stopped before collection", async () => {
  const recording = startRecordingTelemetry();
  try {
    const stop = startRuntimeMetrics();
    stop();
    expect(await recording.metrics()).toEqual([]);
  } finally {
    await recording.restore();
  }
});
