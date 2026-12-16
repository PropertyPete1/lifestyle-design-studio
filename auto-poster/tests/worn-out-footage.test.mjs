/**
 * Repost rule (Peter, Dec 13 2026): footage that has gone out 3+ times has
 * stopped performing and must not be reposted. Dec 15 the Leander and San
 * Antonio tours went out a 5th and 4th time because only the 30-day window
 * was checked.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { getWornOutFootage, MAX_PRIOR_POSTS } from "../src/state.js";

const post = (id, name, extra = {}) => ({ success: true, timestamp: "2026-09-01T12:00:00Z", driveFileId: id, fileName: name, city: "austin", ...extra });

test("footage posted 3 times is worn out, by id and by fileName", () => {
  const log = { posts: [post("a", "A.mp4"), post("a", "A.mp4"), post("a", "A.mp4"), post("b", "B.mp4"), post("b", "B.mp4")] };
  const w = getWornOutFootage(log);
  assert.equal(MAX_PRIOR_POSTS, 3);
  assert.ok(w.ids.has("a"));
  assert.ok(w.fileNames.has("A.mp4"));
  assert.ok(!w.ids.has("b"));
});

test("counts across cities and ignores failed and other-brand posts", () => {
  const log = { posts: [
    post("c", "C.mp4", { city: "austin" }),
    post("c", "C.mp4", { city: "san-antonio" }),
    post("c", "C.mp4", { success: false }),
    post("c", "C.mp4", { brand: "ldt" }),
  ] };
  assert.ok(!getWornOutFootage(log).ids.has("c"));
  log.posts.push(post("c", "C.mp4", { city: "dallas" }));
  assert.ok(getWornOutFootage(log).ids.has("c"));
});

test("main.js blocks worn-out footage before picking a video", async () => {
  const { readFileSync } = await import("node:fs");
  const src = readFileSync(new URL("../src/main.js", import.meta.url), "utf8");
  assert.match(src, /wornOut\.ids\.has\(video\.id\)/);
});
