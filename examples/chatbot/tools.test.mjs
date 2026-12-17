import { test } from "node:test";
import assert from "node:assert/strict";
import { CallBatch, runTool } from "./src/tools.ts";

test("interleaved calls retain their IDs, arguments and order", () => {
  const batch = new CallBatch();
  batch.add({ index: 0, id: "roll", function: { name: "roll_dice", arguments: '{"count":4,' } });
  batch.add({ index: 1, id: "time", function: { name: "world_clock", arguments: '{"zone":' } });
  batch.add({ index: 1, function: { arguments: '"Asia/Tokyo"}' } });
  batch.add({ index: 0, function: { arguments: '"sides":6}' } });
  const calls = batch.finish("tool_calls");
  assert.deepEqual(
    calls.map((c) => c.id),
    ["roll", "time"],
  );
  const { rolls, total } = runTool(calls[0]);
  assert.equal(rolls.length, 4);
  assert.ok(rolls.every((n) => Number.isInteger(n) && n >= 1 && n <= 6));
  assert.equal(
    total,
    rolls.reduce((a, b) => a + b),
  );
  assert.equal(runTool(calls[1]).zone, "Asia/Tokyo");
});

test("rejects mismatched, duplicate and incomplete tool requests", () => {
  const batch = new CallBatch();
  assert.throws(() => batch.finish("tool_calls"));
  const start = { index: 0, id: "a", function: { name: "roll_dice" } };
  batch.add(start);
  assert.throws(() => batch.finish("stop"));
  assert.throws(() => batch.add({ ...start, id: "b" }));
  assert.throws(() => batch.add({ ...start, index: 1 }));
});

test("only known functions with bounded inputs run", () => {
  const call = (name, args) => runTool({ function: { name, arguments: JSON.stringify(args) } });
  assert.throws(() => call("unknown", {}));
  assert.throws(() => call("roll_dice", null));
  assert.ok(call("roll_dice", { count: 1e9, sides: 6 }).error);
  assert.ok(call("roll_dice", { count: 2, sides: 1 }).error);
  assert.ok(call("world_clock", { zone: "Not/A_City" }).error);
});
