import { monitorEventLoopDelay } from "node:perf_hooks";
import { getHeapStatistics } from "node:v8";
import type { ObservableResult } from "@opentelemetry/api";
import { instruments } from "./telemetry.js";

export function startRuntimeMetrics(): () => void {
  const { loopDelayMax, heapUsed, heapLimit } = instruments();
  const delay = monitorEventLoopDelay({ resolution: 20 });
  const observeDelay = (result: ObservableResult) => {
    if (!delay.count) return;
    result.observe(delay.max / 1_000_000);
    // A lifetime maximum would keep reporting one stall until the next deploy.
    delay.reset();
  };
  const observeUsed = (result: ObservableResult) =>
    result.observe(getHeapStatistics().used_heap_size);
  const observeLimit = (result: ObservableResult) =>
    result.observe(getHeapStatistics().heap_size_limit);
  delay.enable();
  loopDelayMax.addCallback(observeDelay);
  heapUsed.addCallback(observeUsed);
  heapLimit.addCallback(observeLimit);
  return () => {
    delay.disable();
    loopDelayMax.removeCallback(observeDelay);
    heapUsed.removeCallback(observeUsed);
    heapLimit.removeCallback(observeLimit);
  };
}
