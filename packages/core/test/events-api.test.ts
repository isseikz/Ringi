import { test } from "node:test";
import assert from "node:assert/strict";
import { RunEvent } from "../src/events.ts";
import { ROUTES } from "../src/api.ts";

test("RunEvent が usage イベントを受け付ける", () => {
  const ev = RunEvent.parse({
    project_id: "stepfret",
    run_id: "run_01HTQ5W8Z3K2N4P6Q8R0S2T4V6",
    seq: 3,
    at: "2026-10-18T09:00:00Z",
    type: "usage",
    usage: { input_tokens: 1200, output_tokens: 350, cache_read_tokens: 800, cost_usd: 0.02 },
  });
  if (ev.type !== "usage") assert.fail("usage イベントが通っていない");
  assert.equal(ev.usage.input_tokens, 1200);
  assert.equal(ev.usage.cost_usd, 0.02);
});

test("ROUTES にワーカーのルートが表どおり足されている", () => {
  assert.equal(ROUTES.listWorkers.method, "GET");
  assert.equal(ROUTES.listWorkers.path, "/api/workers");
  assert.equal(ROUTES.getWorkersConfig.method, "GET");
  assert.equal(ROUTES.getWorkersConfig.path, "/api/workers/config");
  assert.equal(ROUTES.putWorkersConfig.method, "PUT");
  assert.equal(ROUTES.putWorkersConfig.path, "/api/workers/config");
});
