import assert from "node:assert/strict";
import { it } from "node:test";
import { createModuleLifecycle, runningChildrenCount } from "../pi-extension/subagents/lifecycle.ts";

it("only the active module counts children and can renew its cancellation scope", () => {
  assert.equal(runningChildrenCount(), 0, "a standalone child has no published count");
  const first = createModuleLifecycle(true, () => 1);
  const operation = first.operationSignal();
  const inert = createModuleLifecycle(false, () => 9);
  inert.startSession();
  assert.equal(runningChildrenCount(), 1);
  assert.equal(inert.signal.aborted, true);
  assert.equal(operation.aborted, false);

  first.endSession();
  assert.equal(operation.aborted, true);
  first.startSession();
  const resumed = first.operationSignal();
  assert.equal(resumed.aborted, false);
  assert.equal(operation.aborted, true, "an earlier operation cannot acquire the next session's signal");

  const replacement = createModuleLifecycle(true, () => 2);
  assert.equal(resumed.aborted, true);
  first.endSession();
  first.startSession();
  assert.equal(first.signal, resumed);
  assert.equal(replacement.signal.aborted, false);
  assert.equal(runningChildrenCount(), 2);

  const caller = new AbortController();
  const nextOperation = replacement.operationSignal(caller.signal);
  caller.abort();
  assert.equal(nextOperation.aborted, true);
  assert.equal(replacement.signal.aborted, false);
});
