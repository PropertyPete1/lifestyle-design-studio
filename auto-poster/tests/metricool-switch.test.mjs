/**
 * The Metricool switch — 2026-12-05.
 *
 * Metricool's paid plan lapsed in late November and the free plan has no API,
 * so every call returned 401. The 401 at upload killed the daily run BEFORE
 * the Drive delivery, so nothing reached "Ready to Post" from Nov 30 on. Peter
 * now posts the main account by hand, so the daily run must deliver and log
 * without touching Metricool. These tests pin that, textually, the same way
 * workflow-env.test.mjs pins env vars: what matters is that the guard is in
 * front of every Metricool call main.js makes, and that the workflow defaults
 * it off.
 */
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "fs";
import { join, dirname } from "path";
import { fileURLToPath } from "url";

const HERE = dirname(fileURLToPath(import.meta.url));
const MAIN = readFileSync(join(HERE, "..", "src", "main.js"), "utf-8");
const WF = readFileSync(join(HERE, "..", "..", ".github", "workflows", "post.yml"), "utf-8");

describe("the Metricool switch", () => {
  test("main.js reads METRICOOL_ENABLED, unset meaning ON", () => {
    assert.match(MAIN, /const METRICOOL_ENABLED = process\.env\.METRICOOL_ENABLED !== "false";/);
  });

  test("the daily poster step defaults it OFF in post.yml", () => {
    const step = WF.slice(WF.indexOf("- name: Run auto-poster (today's market)"), WF.indexOf("- name: Commit posted-log"));
    assert.match(step, /METRICOOL_ENABLED: \$\{\{ vars\.METRICOOL_ENABLED \|\| 'false' \}\}/);
  });

  test("every Metricool call in main.js sits behind the switch", () => {
    for (const call of ["getRecentIgPosts(", "uploadVideoToMetricool(", "createPost("]) {
      const at = MAIN.indexOf(call, MAIN.indexOf("METRICOOL_ENABLED = process.env"));
      assert.ok(at > 0, `${call} not found`);
      const before = MAIN.slice(Math.max(0, at - 900), at);
      assert.match(before, /!METRICOOL_ENABLED/, `${call} is not guarded by the switch`);
    }
  });

  test("LinkedIn (which posts through Metricool) is skipped when it is off", () => {
    assert.match(MAIN, /SLOT === DAILY_SLOT && !TEST_DELIVERY_ONLY && !METRICOOL_ENABLED\)/);
  });

  test("with the switch off the run still delivers to Drive and writes the log", () => {
    // Delivery is gated on DRY_RUN alone and the log on DRY_RUN/TEST_DELIVERY_ONLY
    // alone — neither may grow a Metricool condition.
    assert.match(MAIN, /if \(!DRY_RUN\) \{\n\s+try \{\n\s+const driveToken = await getAccessToken\(\);\n\s+deliveryResult = await deliverToOwner/);
    assert.match(MAIN, /\/\/ Record in log \(skip in dry-run mode and TEST_DELIVERY_ONLY mode\)\n\s+if \(!DRY_RUN && !TEST_DELIVERY_ONLY\) \{/);
  });
});
