// LinkedIn ethics gate (2026-12-03). The Nov 29 auto-post invented a listing,
// mixed up the buyer/seller sides and described calling the other agent's
// sellers directly. It went out under Peter's, Steven's and the brokerage's
// names. These pin the backstop that keeps that shape from ever posting again.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { ethicsViolations } from "../src/linkedin.js";

const NOV_29_POST = `Had a listing this week that almost fell apart before we even opened escrow. Seller's agent went silent. No communication for four days. The sellers started panicking. We were one missed call away from them walking.

Here's what saved it.

1. I stepped in and called the sellers directly. Not to bypass the other agent. To understand what was actually happening.

2. I looped the listing agent back in immediately.

3. I sent a simple one page summary to everyone involved.

The deals that blow up aren't usually about market conditions or bad clients. They're about someone not showing up when things get quiet.`;

const ids = (t) => ethicsViolations(t).map(v => v.id);

test("the Nov 29 post is blocked, for the right reasons", () => {
  const got = ids(NOV_29_POST);
  for (const id of ["contacts_other_sides_client", "fabricated_deal", "recent_event_story", "non_texas_term"]) {
    assert.ok(got.includes(id), `expected ${id} in ${got}`);
  }
});

test("contacting or going around the other side is blocked", () => {
  assert.ok(ids("So I texted the buyers directly.").includes("contacts_other_sides_client"));
  assert.ok(ids("I worked directly with the sellers to fix it.").includes("directly_with_other_side"));
  assert.ok(ids("Sometimes you have to go around the listing agent.").includes("bypass_agent"));
});

test("invented events and client stories are blocked", () => {
  assert.ok(ids("I watched an agent this morning tell me she was quitting.").includes("recent_event_story"));
  assert.ok(ids("We just closed a deal that taught me something.").includes("fabricated_deal"));
  assert.ok(ids("A client told me she almost walked.").includes("my_client_story"));
  assert.ok(ids("Agents on our team earn $200k.").includes("dollar_figure"));
});

test("plain advice and opinion pass", () => {
  for (const t of [
    "Every agent has had a deal go quiet. The fix is the same every time: over-communicate with your own client and keep the other agent in the loop.",
    "Most agents think their split is what's holding them back. It's not. Support is.",
    "Agents who price right move inventory in any market.",
    "If you want to talk about what we're building at Lifestyle Design Realty, send me a DM.",
  ]) {
    assert.deepEqual(ids(t), [], t);
  }
});

test("topics that can only be met by inventing a story stay removed", () => {
  const src = readFileSync(new URL("../src/linkedin.js", import.meta.url), "utf8");
  assert.ok(!/key:\s*"deal_story"/.test(src), "deal_story topic is back");
  assert.ok(!/key:\s*"team_wins"/.test(src), "team_wins topic is back");
  assert.match(src, /NEVER invent events/);
  assert.match(src, /another agent's client/);
});
