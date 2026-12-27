import assert from "node:assert/strict";
import test from "node:test";
import { batchCheckTone } from "../src/web/components/key-workspace-utils.js";

test("key workspace distinguishes skipped checks, failures, and successes", () => {
  assert.equal(batchCheckTone({ updated: 0, failed: 0 }), "warning");
  assert.equal(batchCheckTone({ updated: 0, failed: 1 }), "error");
  assert.equal(batchCheckTone({ updated: 1, failed: 1 }), "warning");
  assert.equal(batchCheckTone({ updated: 1, failed: 0 }), "success");
  assert.equal(batchCheckTone({ changed: 1 }), null);
  assert.equal(batchCheckTone({ inserted: 0, skipped: 1 }), null);
});
