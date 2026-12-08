// The Ready to Post file name carries the CHICAGO date. With the UTC date, a
// reel built after 6 PM CT was named for the next day (DALLAS_2026-12-08 was
// the Dec 7 reel), and the 1 PM check-in that finds "today's" reel by the date
// in the name could pick yesterday's market.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { chicagoDay } from "../src/cadence.js";

const src = readFileSync(fileURLToPath(new URL("../src/delivery.js", import.meta.url)), "utf-8");

test("Ready to Post and manifest names use chicagoDay, not the UTC date", () => {
  assert.match(src, /import \{ chicagoDay \} from "\.\/cadence\.js";/);
  assert.match(src, /const fileName = `\$\{city\.toUpperCase\(\)\}_\$\{chicagoDay\(new Date\(\)\)\}_/);
  assert.match(src, /MANIFEST_\$\{city\.toUpperCase\(\)\}_\$\{chicagoDay\(new Date\(\)\)\}\.txt/);
  assert.doesNotMatch(src, /toISOString\(\)\.slice\(0, 10\)\}_\$\{basename/);
});

test("11:47 PM CT on Dec 7 is still Dec 7 in Chicago", () => {
  assert.equal(chicagoDay(new Date("2026-12-08T05:47:42Z")), "2026-12-07");
  assert.equal(chicagoDay(new Date("2026-12-08T06:04:48Z")), "2026-12-08");
});
