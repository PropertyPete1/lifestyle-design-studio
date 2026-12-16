/**
 * Lifestyle Design Realty — Auto Poster
 * 
 * Runs on GitHub Actions cron. Posts one video per city per scheduled time.
 * 
 * IG-FIRST FLOW:
 * 1. Check IG profile (via Metricool) — get last 30 days of posts with thumbnails + duration
 * 2. List Drive videos for the target city
 * 3. For each Drive video, check if it matches any IG post from last 30 days
 *    using perceptual hash matching (duration filter + thumbnail comparison)
 * 4. Pick 3 candidates that are NOT on IG in last 30 days, sorted by oldest-last-post
 * 5. Try each in order: download → voiceover → caption → upload → post
 * 6. Caption: reuse original IG caption (restructured) if HIGH-CONFIDENCE match, else generate fresh
 * 7. Log result to posted-log.json
 * 
 * MATCHING RULES (asymmetric confidence):
 * - BLOCKING a video: hash distance < 10 = auto-block (definite match)
 *   hash distance 10-17 = requires AI vision confirmation (too many false positives
 *   from similar-looking real estate videos in different cities)
 * - REUSING a caption (risky direction): requires distance < 10 AND city consistency check
 *   Falls back to fresh caption if confidence is insufficient.
 */

import { listCityVideos, downloadVideo, getAccessToken } from "./drive.js";
import { getRecentIgPosts, uploadVideoToMetricool, createPost } from "./metricool.js";
import { verifyReelPublication, applyReelVerification, findReelEntryIndex } from "./reel-verify.js";
import { generateCaption, generateCaptionFromOriginal, findCommunity, matchCommunityForVideo } from "./caption.js";
import { botCaptionFingerprints } from "./caption-provenance.js";
import { processVoiceover, cleanup } from "./voiceover.js";
import { runPriceConsistencyCheck, readVideoOverlays, extractPriceCheckFrames } from "./price-check.js";
import { processBurnedCaptions } from "./burned-captions.js";
import { detectBurnedCaptions } from "./source-respect.js";
import { prePostQualityCheck } from "./quality-check.js";
import { applyFreshness } from "./freshness.js";
import { deliverToOwner } from "./delivery.js";
import { runWeeklyAnalytics, loadWeights } from "./analytics.js";
import { planVariation } from "./variation.js";
import { burnHookPlate, plateTextFromCaption } from "./reel-hook-burn.js";
import { loadLog, saveLog, hasRecentPost, hasRecentLinkedinPost, recordPost, getRecentlyPostedIds, getRecentlyPostedFileNames, getRecentlyPostedIdsAllCities, getRecentlyPostedFileNamesAllCities, getWornOutFootage, loadBlocklist, blocklistVideo, isBlocklisted, loadSkipList, getSkippedDriveIds, getEverPostedIds, getEverPostedFileNames } from "./state.js";
import { recordPublish, recordPublishVerification } from "./publish-manifest.js";
import { mirrorToDrive } from "./manifest-mirror.js";
import { applyPromoteAhead } from "./promote-ahead.js";
import { loadDecision, applyDecision, decisionFileLog } from "./drive-decision.js";
import { loadCadence, saveCadence, cadenceGate, proposeCadence, recordCadenceChange, recordCadenceHold, dailyPublishSeries, rotationPreview, DAILY_SLOT, MARKET_LABELS } from "./cadence.js";
import { announceCadenceChange } from "./cadence-announce.js";
import { postToLinkedin } from "./linkedin.js";
import { claimLinkedinSlot, finalizeLinkedinClaim, releaseLinkedinClaim } from "./linkedin-claim.js";
import { notifyDailyFailure, notifyDailyOutcome, OUTCOME } from "./daily-notify.js";
import { remedyFor } from "./failure-remedy.js";
import { computeContentHash, findContentDuplicate, CONTENT_DUP_THRESHOLD } from "./content-hash.js";
import { loadMatches, saveMatches, getVideoHashes, getIgPostHash, hammingDistance, getLocalDuration, aiVisionCompare, extractFrames } from "./matcher.js";
import { writeFileSync, unlinkSync, existsSync, readFileSync } from "fs";
import { join } from "path";
import { tmpdir } from "os";
import { routeWarnChannel } from "./yt-evidence.js";
// The Actions log drops the warn channel entirely (proven on two preserved
// runs) — route it to stdout at every entrypoint. See yt-evidence.js.
routeWarnChannel();

// Prevent unhandled EPIPE crashes from Anthropic SDK's keepalive agent.
// These occur when a stale TLS socket is reused after a failed request (e.g., 413).
process.on("uncaughtException", async (err) => {
  if (err.code === "EPIPE" || err.code === "ECONNRESET") {
    console.warn(`[Process] Suppressed ${err.code} on socket — retrying operation will use a fresh connection`);
    return; // Don't crash — the retry logic in the SDK will handle it
  }
  // Re-throw anything else
  console.error("[Process] Uncaught exception:", err);
  // An uncaught exception does NOT pass through main().catch(), so without this
  // it is the one way a run can still die completely silently. The exit is
  // deferred until the alert settles — returning from this handler does not end
  // the process, and the pending request keeps the loop alive until it does.
  // Read the env directly rather than the consts below: this handler is
  // registered before they are initialised, and an exception thrown during
  // module evaluation would otherwise hit the temporal dead zone and replace
  // the real error with a ReferenceError.
  await notifyDailyFailure({
    pipeline: "Reels",
    label: `${process.env.CITY || "san_antonio"} ${process.env.SLOT || "am"}`,
    outcome: OUTCOME.FAILED,
    reason: `Uncaught exception: ${err.message}`,
    remedy: remedyFor(err),
    detail: err.stack,
  }).catch(() => {});
  process.exit(1);
});

const DRY_RUN = process.env.DRY_RUN === "true";
// The hook-guidance kill switch. post.yml has no top-level `env:`, so a
// variable not named in a job's own env block never reaches the process —
// which means this must be added to each reels job's env to be settable at
// all. Set the repo variable HOOK_GUIDANCE to "false" to stop the decision
// file's hook preferences reaching the caption prompt without a revert;
// unset means ON. The channel is hot on the first run after merge.
const HOOK_GUIDANCE = process.env.HOOK_GUIDANCE !== "false";
const CITY = process.env.CITY || "san_antonio";
const FORCE = process.env.FORCE === "true"; // Manual override to bypass the content-duplicate guard
const TEST_DELIVERY_ONLY = process.env.TEST_DELIVERY_ONLY === "true"; // Test delivery pipeline only — no social posts, no log entry
// METRICOOL SWITCH (2026-12-05). Metricool's paid plan lapsed in late Nov and
// the free plan has no API, so every call returns 401 — and the 401 at upload
// killed the run BEFORE the Drive delivery, so nothing reached "Ready to Post".
// Peter now posts the main account by hand from Chrome, so the daily run's job
// is: pick, edit, caption, deliver to Drive, log. With the switch off the run
// makes NO Metricool call (no IG check, no upload, no satellite fan-out, no
// LinkedIn post) and still delivers and logs. Set the repo variable
// METRICOOL_ENABLED to "true" to bring the fan-out back once a paid plan is on.
// post.yml defaults it to "false"; unset in the process (local runs) means ON,
// so nothing changes for a run that does not go through the workflow.
const METRICOOL_ENABLED = process.env.METRICOOL_ENABLED !== "false";
const FORCE_VIDEO_ID = process.env.FORCE_VIDEO_ID || ""; // Pin a specific Drive file ID for testing
// "am" is the ONE live slot (cadence.js DAILY_SLOT) since 2026-09-24; "pm" is
// retired for every city and stands down at the cadence gate. Passed by
// post.yml from the market step or the dispatch form.
const SLOT = process.env.SLOT || DAILY_SLOT;
// Debut lane (promote-ahead). ON by default; set PROMOTE_AHEAD=false to stand
// it down without a deploy. post.yml passes this through on every city job —
// the workflow has no top-level `env:`, so a variable that is not named in each
// job's own env block never reaches this process at all.
const PROMOTE_AHEAD = process.env.PROMOTE_AHEAD !== "false";
const PROMOTE_AHEAD_SLOTS = (process.env.PROMOTE_AHEAD_SLOTS || "am")
  .split(",").map(s => s.trim()).filter(Boolean);

// Match thresholds (asymmetric):
// BLOCKING: distance < 10 = definite same video, block immediately
// distance 10-17 = ambiguous zone, requires AI vision confirmation before blocking
const BLOCK_THRESHOLD = 18;
const AI_CONFIRM_THRESHOLD = 10; // Below this = auto-block; 10-17 = AI vision check
// CAPTION REUSE: distance < 5 = auto-reuse (extremely high confidence)
// distance 5-9 = requires AI vision confirmation before reusing caption
// (risky direction: wrong caption looks bad to followers — worse than wrong block)
const CAPTION_REUSE_THRESHOLD = 10; // Overall threshold: above this = never reuse
const CAPTION_AUTO_REUSE_THRESHOLD = 5; // Below this = auto-reuse without AI check

// City keywords for cross-city caption detection
const CITY_KEYWORDS = {
  san_antonio: ["san antonio", "sanantonio", "sa ", "alamo"],
  austin: ["austin", "hill country", "round rock", "cedar park", "pflugerville"],
  dallas: ["dallas", "dfw", "fort worth", "frisco", "plano", "mckinney"],
};

/**
 * Check if a caption clearly references a DIFFERENT city than the posting city.
 * Returns true if the caption should NOT be reused for this city.
 */
function captionCityMismatch(caption, postingCity) {
  if (!caption) return false;
  const lower = caption.toLowerCase();

  // Check if caption references a different city
  for (const [city, keywords] of Object.entries(CITY_KEYWORDS)) {
    if (city === postingCity) continue; // Skip our own city
    for (const kw of keywords) {
      if (lower.includes(kw)) {
        // Also check if it references our city too (some captions mention multiple)
        const ourKeywords = CITY_KEYWORDS[postingCity] || [];
        const mentionsOurCity = ourKeywords.some(k => lower.includes(k));
        if (!mentionsOurCity) {
          return true; // References another city but NOT ours
        }
      }
    }
  }
  return false;
}

/**
 * Read the live posted-log.json off main, or null if it cannot be read.
 *
 * Used by the video guard (checkRemoteLog). The LinkedIn guard no longer reads
 * and hopes — it CLAIMS the slot with a compare-and-swap write before posting;
 * see src/linkedin-claim.js for the whole story.
 */
async function fetchRemoteLog() {
  const token = process.env.GITHUB_TOKEN;
  if (!token) {
    console.warn("[RemoteCheck] No GITHUB_TOKEN — skipping remote log check");
    return null;
  }
  // Use GitHub Contents API — NOT raw.githubusercontent.com (which is CDN-cached ~5 min)
  const url = `https://api.github.com/repos/PropertyPete1/lifestyle-design-studio/contents/auto-poster/posted-log.json?ref=main&t=${Date.now()}`;
  const resp = await fetch(url, {
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: "application/vnd.github.raw",
      "X-GitHub-Api-Version": "2022-11-28",
    },
  });
  if (!resp.ok) {
    console.warn(`[RemoteCheck] GitHub API returned ${resp.status} — skipping check (fail-open)`);
    return null;
  }
  return await resp.json();
}

async function checkRemoteLog(city, slot) {
  try {
    const remoteLog = await fetchRemoteLog();
    if (!remoteLog) return false;
    const slotCutoff = Date.now() - 20 * 60 * 60 * 1000;
    const hardCooldown = Date.now() - 2 * 60 * 60 * 1000;
    const posts = (remoteLog.posts || []).filter(p => p.city === city && !p.type && p.platform !== "instagram_main_native" && p.type !== "trial_variant" && p.type !== "trial_variant_confirm");
    let conflict = false;
    for (const p of posts) {
      const ts = new Date(p.timestamp).getTime();
      // Hard cooldown: same city within 2h
      if (ts > hardCooldown) {
        console.log(`[RemoteCheck] ⚠️ CONFLICT: ${city} posted within 2h (hard cooldown)`);
        conflict = true;
        break;
      }
      // Slot guard: same city + same slot within 20h
      const entrySlot = p.slot || "pm";
      if (entrySlot === slot && ts > slotCutoff) {
        console.log(`[RemoteCheck] ⚠️ CONFLICT: Remote posted-log shows ${city} slot ${slot} posted in last 20h`);
        conflict = true;
        break;
      }
    }
    if (!conflict) {
      console.log(`[RemoteCheck] ✓ No conflict — remote log clear for ${city} slot ${slot}`);
    }
    return conflict;
  } catch (err) {
    console.warn(`[RemoteCheck] Error checking remote log: ${err.message} — proceeding anyway (fail-open)`);
    return false;
  }
}

async function main() {
  console.log("=".repeat(60));
  console.log(`[AutoPoster] Starting for city: ${CITY}, slot: ${SLOT}`);
  console.log(`[AutoPoster] Mode: ${TEST_DELIVERY_ONLY ? "TEST DELIVERY ONLY (no social posts)" : DRY_RUN ? "DRY RUN" : "LIVE"}`);
  console.log(`[AutoPoster] Time: ${new Date().toLocaleString("en-US", { timeZone: "America/Chicago" })} CT`);
  console.log("=".repeat(60));

  // Run weekly analytics feedback loop (if stale or missing)
  try {
    const weights = loadWeights();
    const lastUpdate = weights.lastUpdated ? new Date(weights.lastUpdated) : null;
    const daysSinceUpdate = lastUpdate ? (Date.now() - lastUpdate.getTime()) / 86400000 : Infinity;
    if (daysSinceUpdate >= 7) {
      console.log(`[AutoPoster] Performance weights stale (${Math.round(daysSinceUpdate)}d old) — running analytics...`);
      await runWeeklyAnalytics(7);
    } else {
      console.log(`[AutoPoster] Performance weights fresh (updated ${Math.round(daysSinceUpdate)}d ago)`);
    }
  } catch (err) {
    console.warn(`[AutoPoster] Analytics update failed (non-fatal): ${err.message}`);
  }

  // Load state
  const log = loadLog();

  // Idempotency guard: don't double-post if cron fires twice (slot-aware)
  if (!DRY_RUN && !TEST_DELIVERY_ONLY) {
    const guard = hasRecentPost(log, CITY, SLOT, 20);
    if (guard.blocked) {
      console.log(`[AutoPoster] BLOCKED: ${guard.reason}. Exiting.`);
      process.exit(0);
    }
  }

  // Step 0: Read the performance decision file.
  //
  // BEFORE Drive is listed and before IG is read, because it is pure advice
  // with no side effects and reading it first means the run log opens by saying
  // which decision — if any — the rest of the run is operating under. It cannot
  // fail the run: every failure path inside loadDecision returns
  // { usable: false } with a reason, and the selector treats that exactly as it
  // treats no file at all.
  console.log("\n[Step 0] Reading performance decision file...");
  const decision = await loadDecision();
  // WHICH FILE, ON EVERY RUN. The writer cannot overwrite in place — the Drive
  // connector it uses can only replace — so this id is different on every
  // decision run, and a run log that named no file left "did we read the new
  // one?" answerable only by comparing the prose of safe_to_act_reason between
  // two runs. That is how this was actually settled on 2026-09-18.
  for (const line of decisionFileLog(decision.file)) console[line.level](line.text);
  if (!decision.usable) {
    console.log(`[Step 0] No usable decision — running as today. Reason: ${decision.reason}`);
  } else if (decision.plan.queueSuppressed) {
    // safe_to_act false: the queue is barred, the cadence analysis is not.
    console.log(`[Step 0] Decision file QUEUE SUPPRESSED — ${decision.reason}`);
    console.log("[Step 0] post[] and dont_post[] ignored; how_many is still read (it does not depend on the manifest)");
  } else {
    console.log(`[Step 0] Decision file OK — ${decision.plan.ranked.length} ranked, ${decision.plan.exclude.size} excluded, ${decision.plan.skipped.length} unactionable`);
  }

  // HOOK GUIDANCE, reported on every run — before the cadence gate, so a slot
  // that stands down still says what the decision file offered the caption
  // lane. The count is post-sanitizing: a file carrying hooks that all fail
  // the bounds reports 0 here, which is the difference between "the writer
  // stopped producing them" and "we are refusing them" — indistinguishable
  // from the posted-log tag alone, since a stood-down slot writes no entry.
  const hookCount = decision.plan?.hooks?.length ?? 0;
  // Reported above the normal lines, and NOT as a complaint about the source
  // post — the reel behind the 2026-09-10 example is fine, the correction is in
  // the same breath. What is refused is reproducing the shape on footage nobody
  // scripted, where the only way to open on the figure is to invent it.
  for (const r of decision.plan?.hookRefusals ?? []) {
    console.warn(`[Step 0] ⚠️ HOOK GUIDANCE NOT IMITABLE (device: "${r.phrase}") — reproducing this would need a figure the footage may not supply: ${r.text}`);
  }
  // Every other entry that did not reach the prompt whole. The summary line
  // below counts survivors only, and a count cannot show what is missing: on
  // 2026-09-18 it read "3 preference(s)" while the file's most repeatable hook
  // had been dropped for a word in its description.
  for (const d of decision.plan?.hookDrops ?? []) {
    if (d.kind === "description_withheld") {
      console.log(`[Step 0] Hook guidance: "${d.text}" goes on WITHOUT its description — the description uses "${d.word}", which the caption's CTA rules count`);
    } else if (d.kind === "banned_word") {
      console.warn(`[Step 0] ⚠️ HOOK GUIDANCE DROPPED — it uses "${d.word}", which the caption's CTA rules count: ${d.text}`);
    } else if (d.kind === "over_cap") {
      console.log(`[Step 0] Hook guidance: not used, weaker than the ones sent: ${d.text.slice(0, 80)}`);
    }
  }
  if (!HOOK_GUIDANCE) {
    console.log("[Step 0] Hook guidance OFF (HOOK_GUIDANCE=false) — captions run as before");
  } else if (hookCount > 0) {
    console.log(`[Step 0] Hook guidance: ${hookCount} preference(s) will reach the fresh-caption prompt`);
    for (const h of decision.plan.hooks) console.log(`[Step 0]   - ${h}`);
  } else {
    const raw = decision.plan?.hooksRaw ?? 0;
    const shape = decision.plan?.hooksShape ?? "absent";
    console.log(
      raw > 0
        ? `[Step 0] Hook guidance: NONE SURVIVED — the file carried ${raw} entr(ies) of type "${shape}" and the bounds refused every one. This is OUR fault, not the writer's.` +
          (decision.plan?.hooksKeys?.length ? ` Entry keys: ${decision.plan.hooksKeys.join(", ")}` : "")
        : `[Step 0] Hook guidance: none — hooks_that_work[] is ${shape} in the decision file (nothing to refuse). The writer is not populating it.`
    );
  }

  // TODAY'S MARKET. The daily decision file may name it (its `today` block,
  // day-scoped in drive-decision.js so yesterday's file names nothing); the
  // calendar rotation — San Antonio → Austin → Dallas by Chicago date — takes
  // every day it does not. Said here, before the gate, so a run that stands
  // down still says which market had the day and why.
  const todayBlock = decision.plan?.today ?? null;
  if (todayBlock?.present) {
    console.log(`[Step 0] Today block: ${todayBlock.reason}`);
    if (todayBlock.honoured) {
      console.log(
        `[Step 0] Today block names market ${todayBlock.market ?? "(none recognised)"} ` +
        `and video ${todayBlock.driveFileId ?? "(none)"}${todayBlock.driveFileId && !todayBlock.videoHonoured ? " — video NOT used" : ""}`
      );
    }
  } else {
    console.log("[Step 0] Today block: none — the calendar rotation decides the market (SA → ATX → DFW by Chicago date)");
  }

  // ═══════════════════════════════════════════════════════════════
  // Step 0b: CADENCE — move the target if the evidence earns it, then enforce
  // ═══════════════════════════════════════════════════════════════
  //
  // The loop runs BEFORE the gate so a change decided this run takes effect
  // this run, and the gate runs before Drive is listed and before IG is read —
  // a capped day should cost nothing, not a download.
  //
  // THE GATE IS THE LAW (2026-09-24). post.yml fires one slot a day, but this
  // gate does not depend on that: whatever starts a run — the cron, Peter, or
  // the external dispatcher that still fires the retired city slots several
  // times a day — only today's market, on the am slot, with the day's single
  // publish unspent, gets past this point. The cap is data (cadence.json,
  // changeable by the loop within floor 1 / ceiling 2); the market is the
  // calendar unless the decision file names one; the slot is code.
  let cadenceState = loadCadence();
  {
    const proposal = proposeCadence({
      state: cadenceState,
      proposed: decision.plan?.postsPerDay ?? null,
      rationale: decision.plan?.postsPerDayRationale ?? null,
      log,
    });
    if (proposal.change) {
      cadenceState = recordCadenceChange(cadenceState, {
        from: proposal.from,
        to: proposal.to,
        proposed: decision.plan?.postsPerDay ?? null,
        evidence: {
          source: "ig_posting_decision_latest.json",
          rationale: decision.plan?.postsPerDayRationale ?? null,
          decision_file_reason: decision.reason,
          observed_publishes_last_14d: dailyPublishSeries(log, new Date(), 14),
        },
        runId: process.env.GITHUB_RUN_ID || null,
      });
      saveCadence(cadenceState);
      console.log(`[Step 0b] CADENCE CHANGED ${proposal.from} -> ${proposal.to}/day — ${proposal.reason}`);
      await announceCadenceChange({
        from: proposal.from,
        to: proposal.to,
        proposed: decision.plan?.postsPerDay ?? null,
        rationale: decision.plan?.postsPerDayRationale ?? null,
        state: cadenceState,
      });
    } else {
      // A refusal is as auditable as an action: "did nothing" and "was never
      // asked" must not look the same six weeks from now.
      cadenceState = recordCadenceHold(cadenceState, {
        proposed: decision.plan?.postsPerDay ?? null,
        reason: proposal.reason,
        runId: process.env.GITHUB_RUN_ID || null,
      });
      saveCadence(cadenceState);
      console.log(`[Step 0b] Cadence HOLD at ${proposal.from}/day — ${proposal.reason}`);
    }
  }

  const gate = cadenceGate(log, { state: cadenceState, city: CITY, slot: SLOT, namedMarket: decision.plan?.today?.market ?? null });
  console.log(`[Step 0b] Today's market: ${gate.market} (${gate.marketSource}) — this run is ${CITY} ${SLOT}`);
  console.log(`[Step 0b] Rotation from today: ${rotationPreview(gate.day, 3).map((r) => `${r.day} ${MARKET_LABELS[r.market]}`).join(", ")}`);
  console.log(`[Step 0b] Cadence gate: ${gate.reason}`);
  if (!gate.allowed) {
    // A stand-down here is the gate doing its job, and how loudly to say so
    // depends on who asked:
    //   - a workflow_dispatch standing down (Peter, or the external dispatcher
    //     that still fires the retired city slots several times a day) is
    //     ROUTINE — the run page gets the annotation, nobody gets mail;
    //   - the SCHEDULED daily slot standing down is NOT — the workflow resolved
    //     today's market itself (scripts/market-today.mjs) and this gate
    //     disagreed, or the day's one publish was already spent by a hand-run
    //     before the cron. Either way nothing posts today, and Peter is told.
    // The backup cron after a successful primary never reaches this line: the
    // 20h idempotency guard above exits it first, silently and correctly.
    const scheduled = process.env.GITHUB_EVENT_NAME === "schedule";
    await notifyDailyOutcome({
      pipeline: "Reels",
      label: `${CITY} ${SLOT}`,
      outcome: scheduled ? OUTCOME.NOTHING_TO_POST : OUTCOME.SKIPPED,
      reason:
        `Cadence gate (${gate.standDown}): ${gate.reason}. Today's market is ${gate.market} (${gate.marketSource}); ` +
        `${gate.used}/${gate.target} publishes made on ${gate.day} (CT). This run is standing down by design, not failing.`,
      remedy: scheduled
        ? "The scheduled daily slot stood down, so nothing posts today unless today's market is dispatched by hand. " +
          "off_market: the workflow's market step and the gate disagreed about the decision file's today block — compare the " +
          "[MarketToday] lines in the previous step with the [Step 0] lines above. cap: today's publish already happened " +
          "(posted-log.json, today's date in CT)."
        : null,
    });
    console.log(`[AutoPoster] ${CITY} ${SLOT}: standing down at the cadence gate (${gate.standDown}). Exiting.`);
    process.exit(0);
  }

  // Step 1: Check Instagram for recent posts (via Metricool) — get 30 days with full data
  console.log("\n[Step 1] Checking Instagram for recent posts (30 days)...");
  let igPosts = [];
  try {
    if (!METRICOOL_ENABLED) throw new Error("Metricool is switched off (METRICOOL_ENABLED=false)");
    igPosts = await getRecentIgPosts(30);
  } catch (err) {
    console.warn(`[Step 1] IG check failed (non-fatal): ${err.message}`);
    console.warn("[Step 1] Falling back to posted-log.json only");
  }

  // Pre-compute IG thumbnail hashes for matching
  // NOTE: Hash ALL posts with thumbnails, even without duration.
  // Duration is only used as a pre-filter optimization; the hash is the real discriminator.
  // Metricool doesn't return durationSeconds for ~55% of reels (API limitation).
  console.log("[Step 1] Computing IG thumbnail hashes for matching...");
  const igWithHashes = [];
  const unmatchable = [];
  for (const post of igPosts) {
    if (!post.thumbnailUrl) {
      igWithHashes.push({ ...post, thumbHash: null });
      unmatchable.push(post);
      continue;
    }
    const hash = await getIgPostHash(post.thumbnailUrl);
    if (hash) {
      igWithHashes.push({ ...post, thumbHash: hash });
    } else {
      igWithHashes.push({ ...post, thumbHash: null });
      unmatchable.push(post);
    }
  }
  const hashCount = igWithHashes.filter(p => p.thumbHash).length;
  console.log(`[Step 1] Got ${hashCount}/${igPosts.length} IG thumbnail hashes`);

  // Log unmatchable posts for visibility
  if (unmatchable.length > 0) {
    console.log(`[Step 1] ${unmatchable.length} unmatchable IG posts (no thumbnail/duration/hash):`);
    unmatchable.slice(0, 5).forEach(p => {
      const reason = !p.thumbnailUrl ? "no thumbnail" : !p.duration ? "no duration (image post?)" : "hash failed";
      const date = p.publishedAt?.dateTime || "unknown date";
      console.log(`  - ${p.reelId} (${date}): ${reason}`);
    });
    if (unmatchable.length > 5) console.log(`  ... and ${unmatchable.length - 5} more`);
  }

  // Step 2: List Drive videos for this city
  console.log(`\n[Step 2] Listing Drive videos for ${CITY}...`);
  const allVideos = await listCityVideos(CITY);

  if (allVideos.length === 0) {
    // GREEN RUN, NO POST. Exit 0 is right — an empty folder is not a crash — but
    // it must not also be silent, or the slot quietly stops producing and the
    // Actions history looks perfect.
    const reason = `No videos at all in the Drive folder for ${CITY}.`;
    console.log(`[AutoPoster] ${reason} Exiting.`);
    await notifyDailyFailure({
      pipeline: "Reels",
      label: `${CITY} ${SLOT}`,
      outcome: OUTCOME.NOTHING_TO_POST,
      reason,
      remedy: remedyFor("No videos found in Drive"),
    });
    process.exit(0);
  }

  // Step 3: Filter — remove videos that match IG posts from last 30 days
  console.log("\n[Step 3] Filtering videos against IG profile (30-day rule)...");
  
  // Also check posted-log.json as belt-and-suspenders
  const recentLogIds = getRecentlyPostedIds(log, CITY, 30);
  const recentFileNames = getRecentlyPostedFileNames(log, CITY, 30);
  // Cross-city guard: every city posts to the SAME IG/TikTok/YouTube accounts,
  // so a video already posted under a different city is still a duplicate.
  const recentIdsAnyCity = getRecentlyPostedIdsAllCities(log, 30);
  const recentFileNamesAnyCity = getRecentlyPostedFileNamesAllCities(log, 30);
  // Repost rule: footage already posted 3+ times has stopped performing.
  const wornOut = getWornOutFootage(log);
  console.log(`[Step 3] ${recentLogIds.size} videos in posted-log from last 30 days for ${CITY} (${recentFileNames.size} unique fileNames)`);
  console.log(`[Step 3] ${recentIdsAnyCity.size} videos posted across ALL cities in last 30 days (${recentFileNamesAnyCity.size} unique fileNames)`);

  // Load cached matches
  const matchCache = loadMatches();

  // Load QC blocklist
  const blocklist = loadBlocklist();

  // Skip list — videos the owner explicitly skipped in the dashboard.
  // Empty until the dashboard is wired up; see the schema block in state.js.
  const skippedIds = getSkippedDriveIds(loadSkipList());
  if (skippedIds.size > 0) {
    console.log(`[Step 3] Skip list: ${skippedIds.size} videos skipped by the owner`);
  }
  const blocklistCount = Object.keys(blocklist.blockedDriveIds).length;
  if (blocklistCount > 0) {
    console.log(`[Step 3] QC blocklist: ${blocklistCount} permanently blocked videos`);
  }

  // Find eligible videos (not posted in last 30 days, not blocklisted, not too short)
  const eligible = [];
  const blocked = [];
  let durationFilterCount = 0;

  for (const video of allVideos) {
    // Check QC blocklist first (instant)
    if (isBlocklisted(blocklist, video.id)) {
      blocked.push({ video, reason: `qc-blocklist: ${blocklist.blockedDriveIds[video.id].reason.slice(0, 50)}` });
      continue;
    }

    // Owner explicitly skipped this video in the dashboard — never reselect it
    if (skippedIds.has(video.id)) {
      blocked.push({ video, reason: "skip-list (owner skipped in dashboard)" });
      continue;
    }

    // Pre-filter: skip videos shorter than 5 seconds (via Drive metadata)
    const durationMs = video.videoMediaMetadata?.durationMillis;
    if (durationMs && parseInt(durationMs) < 5000) {
      blocked.push({ video, reason: `too short: ${(parseInt(durationMs) / 1000).toFixed(1)}s (Drive metadata)` });
      // Auto-add to blocklist for permanent exclusion
      blocklistVideo(blocklist, video.id, video.name, `Too short: ${(parseInt(durationMs) / 1000).toFixed(1)}s (minimum 5s)`);
      durationFilterCount++;
      continue;
    }

    // Check posted-log by driveFileId (fast)
    if (recentLogIds.has(video.id)) {
      blocked.push({ video, reason: "posted-log" });
      continue;
    }

    // Check posted-log by fileName (catches re-uploaded files with new driveFileId)
    if (recentFileNames.has(video.name)) {
      blocked.push({ video, reason: "posted-log (fileName match — same content, different driveFileId)" });
      continue;
    }

    // Cross-city checks — same accounts receive every city's posts
    if (recentIdsAnyCity.has(video.id)) {
      blocked.push({ video, reason: "posted-log (same driveFileId posted under another city within 30d)" });
      continue;
    }
    if (recentFileNamesAnyCity.has(video.name)) {
      blocked.push({ video, reason: "posted-log (same fileName posted under another city within 30d)" });
      continue;
    }

    // Repost rule: never send out footage that has already been posted 3+ times
    if (wornOut.ids.has(video.id) || wornOut.fileNames.has(video.name)) {
      blocked.push({ video, reason: "worn out (posted 3+ times already; repost rule)" });
      continue;
    }

    // Check if we have a cached match to a recent IG post
    const cached = matchCache[video.id];
    if (cached && cached.length > 0) {
      const matchedPost = cached[0];
      const postedDate = parsePublishedAt(matchedPost.publishedAt);
      const daysSince = (Date.now() - postedDate.getTime()) / (1000 * 60 * 60 * 24);
      if (daysSince <= 30) {
        blocked.push({ video, reason: `matched IG post from ${daysSince.toFixed(0)} days ago` });
        continue;
      }
    }

    eligible.push(video);
  }

  if (durationFilterCount > 0) {
    console.log(`[Step 3] Pre-filtered ${durationFilterCount} videos under 5s (added to blocklist)`);
  }

  console.log(`[Step 3] ${eligible.length} eligible, ${blocked.length} blocked`);
  if (blocked.length > 0) {
    console.log(`[Step 3] Blocked videos:`);
    blocked.slice(0, 5).forEach(b => console.log(`  - ${b.video.name}: ${b.reason}`));
    if (blocked.length > 5) console.log(`  ... and ${blocked.length - 5} more`);
  }

  if (eligible.length === 0) {
    // THE POOL IS EXHAUSTED. Same shape as the empty-folder case: a legitimate
    // exit 0 that must not be quiet. The per-reason tally goes in the alert
    // because "0 eligible" and "0 eligible, 40 of them blocklisted" call for
    // completely different actions from Peter.
    const tally = {};
    for (const b of blocked) {
      const key = String(b.reason).split(":")[0].split("(")[0].trim();
      tally[key] = (tally[key] || 0) + 1;
    }
    const breakdown = Object.entries(tally)
      .sort((a, b) => b[1] - a[1])
      .map(([k, n]) => `  ${n} × ${k}`)
      .join("\n");
    const reason =
      `Every one of the ${allVideos.length} videos for ${CITY} was filtered out — nothing left to post.\n\n` +
      `WHY EACH WAS BLOCKED\n${breakdown}`;
    console.log(`[AutoPoster] ${CITY}: 0 eligible of ${allVideos.length}. Exiting.`);
    await notifyDailyFailure({
      pipeline: "Reels",
      label: `${CITY} ${SLOT}`,
      outcome: OUTCOME.NOTHING_TO_POST,
      reason,
      remedy: remedyFor("All videos for x have been posted"),
    });
    process.exit(0);
  }

  // Step 4: Pick top 3 candidates
  // Sort by: videos with known old matches first (true rotation), then unmatched
  // NEW: If unmatchable IG posts exist, prefer confirmed-old matches over never-matched
  // (never-matched MIGHT be a near-match to an unmatchable post we can't verify)
  const hasUnmatchable = unmatchable.length > 0;
  const sorted = eligible.sort((a, b) => {
    const aMatch = matchCache[a.id];
    const bMatch = matchCache[b.id];
    const aDate = aMatch?.[0]?.publishedAt ? parsePublishedAt(aMatch[0].publishedAt).getTime() : 0;
    const bDate = bMatch?.[0]?.publishedAt ? parsePublishedAt(bMatch[0].publishedAt).getTime() : 0;

    // Both have known old matches: oldest first
    if (aDate > 0 && bDate > 0) return aDate - bDate;

    // If unmatchable posts exist, prefer known-old over never-matched
    if (hasUnmatchable) {
      if (aDate > 0 && bDate === 0) return -1; // a has known history, prefer it
      if (aDate === 0 && bDate > 0) return 1;  // b has known history, prefer it
    }

    // Both unmatched or no unmatchable concern
    if (aDate === 0 && bDate === 0) return 0;
    if (aDate === 0) return 1;
    if (bDate === 0) return -1;
    return aDate - bDate;
  });

  // Use ALL eligible candidates (not just top 3) — iterate until one passes
  //
  // THE DECISION FILE. Advice from the twice-weekly performance run: it orders
  // the pool by post[] rank and drops anything in dont_post[]. It reorders and
  // removes; it never inserts, so nothing Step 3 excluded can come back. When
  // the file is absent — which is its state today — this is a no-op and the
  // rotation order above stands untouched.
  const { candidates: decided, stats: decisionStats } = applyDecision(sorted, decision.plan);
  console.log(
    decisionStats.applied
      ? `[Step 4] Decision file: ${decisionStats.reason}`
      : `[Step 4] Decision file not applied (${decision.usable ? decisionStats.reason : decision.reason})`
  );
  if (decision.plan?.skipped?.length) {
    // Never guessed at — a null drive_file_id is named and dropped.
    for (const s of decision.plan.skipped) {
      console.log(`[Step 4] Decision row rank ${s.rank ?? "?"} skipped: ${s.why} (${s.source_file ?? "no source_file"})`);
    }
  }
  if (decision.plan?.postsPerDay != null) {
    // ENFORCED as of 2026-09-10. The loop at Step 0b moves the target one step
    // toward this number when the dwell and direction rules allow, and the gate
    // above enforces whatever target that leaves. The number is advice; the
    // one-step rule, the floor and the ceiling are what make acting on it safe.
    console.log(
      `[Step 4] Decision file advises ${decision.plan.postsPerDay} post(s)/day ` +
      `(target now ${gate.target}/day): ${decision.plan.postsPerDayRationale ?? "no rationale"}`
    );
  }

  // THE DEBUT LANE. The comparator above sorts never-matched footage to the
  // very back, permanently — see promote-ahead.js for the measurement. This
  // stably partitions the already-filtered list so debuts lead. It is a
  // permutation: it cannot add a candidate the 30-day rule excluded, because it
  // only reorders what `eligible` already contains.
  //
  // It runs AFTER the decision re-rank deliberately: the decision file orders
  // the pool, and the debut lane — am slot only, and only while a backlog
  // exists — takes precedence for its slot. On every other slot the decision
  // ordering stands alone.
  const { candidates, stats: debutStats } = applyPromoteAhead(decided, {
    enabled: PROMOTE_AHEAD,
    slot: SLOT,
    allowedSlots: PROMOTE_AHEAD_SLOTS,
    everPostedIds: getEverPostedIds(log),
    everPostedNames: getEverPostedFileNames(log),
    matchCache,
    // Positive evidence that the live duplicate check can actually see IG. On a
    // Metricool outage igPosts is [] and unmatchable is [] too, so the ceiling
    // alone would read an outage as maximum safety.
    igPostsCount: igPosts.length,
    unmatchableCount: unmatchable.length,
  });
  console.log(
    debutStats.active
      ? `[Step 4] Debut lane ACTIVE: ${debutStats.debut} never-aired ahead of ${debutStats.repost} reposts`
      : `[Step 4] Debut lane inactive (${debutStats.reason})`
  );
  console.log(`\n[Step 4] ${candidates.length} candidates (sorted by rotation priority):`);
  // Show top 5 for logging
  candidates.slice(0, 5).forEach((c, i) => {
    const m = matchCache[c.id];
    const lastPost = m?.[0]?.publishedAt ? parsePublishedAt(m[0].publishedAt).toLocaleDateString() : "never matched";
    console.log(`  ${i + 1}. ${c.name} (last posted: ${lastPost})`);
  });
  if (candidates.length > 5) console.log(`  ... and ${candidates.length - 5} more`);
  if (hasUnmatchable) {
    console.log(`  [Note: ${unmatchable.length} unmatchable IG posts exist — preferring confirmed-old candidates]`);
  }

    // Step 5: Try each candidate
  // FORCE_VIDEO_ID override: skip rotation and use a specific Drive file
  if (FORCE_VIDEO_ID) {
    const forced = allVideos.find(v => v.id === FORCE_VIDEO_ID);
    if (!forced) {
      console.error(`[FORCE_VIDEO_ID] File ${FORCE_VIDEO_ID} not found in Drive folder for ${CITY}. Trying direct metadata...`);
      // Try to get file metadata directly from Drive
      const { getFileMetadata } = await import("./drive.js");
      const meta = await getFileMetadata(FORCE_VIDEO_ID);
      if (meta) {
        candidates.length = 0;
        candidates.push({ id: FORCE_VIDEO_ID, name: meta.name, mimeType: meta.mimeType });
        console.log(`[FORCE_VIDEO_ID] Resolved: ${meta.name}`);
      } else {
        console.error(`[FORCE_VIDEO_ID] Could not resolve file. Aborting.`);
        process.exit(1);
      }
    } else {
      candidates.length = 0;
      candidates.push(forced);
      console.log(`[FORCE_VIDEO_ID] Pinned: ${forced.name} (${forced.id})`);
    }
  }
  let posted = false;
  // The candidate that actually published. `candidate` is block-scoped to the
  // loop below, and the manifest's permalink attachment runs after it — it
  // needs to know which Drive file the permalinks belong to.
  let postedVideo = null;
  let lastError = null;
  let postedBrands = [];
  for (const candidate of candidates) {
    try {
      console.log(`\n${"─".repeat(50)}`);
      console.log(`[Trying] ${candidate.name} (${candidate.id})`);
      
      // Live IG match check: download video, hash, compare against current IG posts
      // Returns { blocked, videoPath } — keeps file on disk if not blocked
      const liveResult = await liveIgMatchCheck(candidate, igWithHashes, matchCache);
      if (liveResult.blocked) {
        console.log(`[Trying] BLOCKED by live IG check — this video was posted in last 30 days`);
        continue;
      }

      // Pass the already-downloaded video path to avoid double download
      const postResult = await postVideo(candidate, log, igWithHashes, matchCache, liveResult.videoPath,
        HOOK_GUIDANCE ? (decision.plan?.hooks ?? []) : [], decision.plan?.decisionFileAt ?? null);

      // Content dedupe rejected this candidate before anything was published —
      // move on to the next one rather than ending the slot with no post.
      if (postResult && postResult.contentDuplicate) {
        console.log(`[Trying] BLOCKED by content dedupe (matches ${postResult.matched}) — trying next candidate`);
        // Record why, so full exhaustion reports the real cause instead of
        // "Last error: undefined" — with a duplicate-heavy library this is the
        // most likely way a slot runs out of candidates.
        lastError = new Error(`content duplicate of ${postResult.matched} (${candidate.name})`);
        continue;
      }

      posted = true;
      postedVideo = candidate;
      // Store post result for verification
      if (postResult && postResult.brands) {
        postedBrands = postResult.brands.filter(b => b.ok && b.postId && b.postId !== "unknown");
      }
      break;
    } catch (err) {
      lastError = err;
      console.error(`[AutoPoster] Failed for ${candidate.name}: ${err.message}`);

      // Auto-blocklist videos that fail for inherent reasons (won't pass on retry)
      const msg = err.message || "";
      const isInherent = msg.includes("Too short") || msg.includes("Too long") ||
        msg.includes("Not vertical") || msg.includes("corrupted") ||
        msg.includes("No video stream") || msg.includes("AI vision:") ||
        msg.includes("File too small");
      if (isInherent) {
        blocklistVideo(blocklist, candidate.id, candidate.name, msg.replace(/^\[QC\] FAILED: /, ""));
        console.log(`[AutoPoster] Added ${candidate.name} to QC blocklist (inherent failure)`);
      }

      console.log("[AutoPoster] Trying next candidate...");
    }
  }

  // Save updated match cache and blocklist (even if video posting failed)
  saveMatches(matchCache);

  // LinkedIn: post text-only recruiting content (DECOUPLED from video success)
  // Fires on the one daily slot, whichever market has the day. It used to be
  // tied to san_antonio pm, and that slot retired on 2026-09-24 with the
  // one-a-day law — leaving LinkedIn pinned to it would have silenced the
  // recruiting post without anyone deciding to. The claim (linkedin-claim.js)
  // plus the 20-hour guard hold it to once a day however many runs reach here.
  if (SLOT === DAILY_SLOT && !TEST_DELIVERY_ONLY && !METRICOOL_ENABLED) {
    // LinkedIn posts through Metricool too; with the switch off it would only
    // fail, claim and release the slot every day. Say so and move on.
    console.log("\n[LinkedIn] Skipped — Metricool is switched off (METRICOOL_ENABLED=false)");
  } else if (SLOT === DAILY_SLOT && !TEST_DELIVERY_ONLY) {
    const hasRecentLinkedin = hasRecentLinkedinPost(log, 20);

    if (hasRecentLinkedin) {
      console.log(`\n[LinkedIn] Already posted in last 20 hours (local log) — skipping`);
    } else if (DRY_RUN) {
      // Dry runs never write to main, so there is nothing to claim.
      try {
        console.log("\n[LinkedIn] DRY RUN — generating without claiming the daily slot...");
        await postToLinkedin({ dryRun: true });
      } catch (err) {
        console.error(`[LinkedIn] ✗ Dry run failed (non-fatal): ${err.message}`);
      }
    } else {
      // CLAIM FIRST, POST SECOND. The claim is a compare-and-swap append to
      // posted-log.json on origin/main: of two racing runs exactly one wins,
      // and the loser's re-read shows the winner's entry. Checking (locally or
      // live) and then acting posted six duplicates in five days — the claim is
      // the only guard whose evidence exists BEFORE the post does.
      // Fail-closed by design; see src/linkedin-claim.js.
      const claim = await claimLinkedinSlot({ hoursAgo: 20 });

      if (!claim.claimed) {
        if (claim.conflict) {
          console.log(`\n[LinkedIn] Already posted in last 20 hours (LIVE log) — skipping (${claim.reason})`);
        } else {
          console.error(`\n[LinkedIn] ✗ Could not claim the daily slot — NOT posting (fail-closed): ${claim.reason}`);
          await notifyDailyFailure({
            pipeline: "LinkedIn",
            label: "daily recruiting post",
            outcome: OUTCOME.NOTHING_TO_POST,
            reason: `Could not claim the LinkedIn slot on main, so the recruiting post was skipped rather than risk a duplicate. ${claim.reason}`,
            remedy: "If GitHub's API was down, re-run the SA pm job once it recovers. Never post manually without checking posted-log.json first.",
          });
        }
      } else {
        try {
          console.log("\n[LinkedIn] Generating daily recruiting post...");
          const liResult = await postToLinkedin({ dryRun: false });
          if (liResult.ok) {
            console.log(`[LinkedIn] ✓ Recruiting post published (topic: ${liResult.topic})`);
            const brands = liResult.brands.map(b => ({ label: b.label, publishAt: b.publishAt }));
            // Upgrade the bare claim on main into the full audit record, and
            // mirror it locally under the SAME timestamp so the end-of-run
            // merge-log-push dedupes instead of double-logging.
            await finalizeLinkedinClaim(claim, { topic: liResult.topic, brands });
            log.posts.push({
              type: "linkedin",
              topic: liResult.topic,
              brands,
              timestamp: claim.timestamp,
              runId: claim.runId,
              success: true,
            });
            saveLog(log);
          } else {
            // Every brand failed — give the slot back so a re-run can post today.
            await releaseLinkedinClaim(claim);
          }
        } catch (err) {
          // LinkedIn failure is non-fatal in both directions
          console.error(`[LinkedIn] ✗ Failed (non-fatal): ${err.message}`);
          const released = await releaseLinkedinClaim(claim);
          if (!released.ok) {
            await notifyDailyFailure({
              pipeline: "LinkedIn",
              label: "daily recruiting post",
              outcome: OUTCOME.NOTHING_TO_POST,
              reason: `The LinkedIn post failed (${err.message}) AND the claim could not be released (${released.reason}). Today's slot stays blocked until the 20h guard expires — safe, but no recruiting post today.`,
              remedy: "Check GitHub API status; the claim entry in posted-log.json can be removed by hand once you have confirmed nothing was posted.",
            });
          }
        }
      }
    }
  }

  // Exit with error if video posting failed (after LinkedIn has had its chance)
  if (!posted) {
    // Every candidate threw. This is the path the ElevenLabs 403 took on every
    // city slot from 2026-07-27 onward, and it notified nobody.
    console.error(`\n[AutoPoster] All video candidates failed. Last error: ${lastError?.message}`);
    await notifyDailyFailure({
      pipeline: "Reels",
      label: `${CITY} ${SLOT}`,
      outcome: OUTCOME.FAILED,
      reason: `Every candidate video failed. Last error: ${lastError?.message || "(none recorded)"}`,
      remedy: remedyFor(lastError),
      detail: lastError?.stack,
    });
    process.exit(1);
  }

  // ═══════════════════════════════════════════════════════════════
  // POST VERIFICATION: confirm what actually PUBLISHED, per network
  // ═══════════════════════════════════════════════════════════════
  //
  // Runs strictly AFTER createPost — it reads a status back and posts nothing,
  // so it cannot double-post — and it records a per-network verdict on the log
  // entry so social-telemetry.js can count real publications instead of
  // reporting tiktok and youtube_shorts as unknown forever. See reel-verify.js
  // for the two rules this path lives by; the shape matches the carousel's.
  if (posted && !DRY_RUN && !TEST_DELIVERY_ONLY && postedBrands.length > 0) {
    const verified = await verifyReelPublication(postedBrands);

    // Stamp the entry this run just wrote. Only `distribution` and
    // `verification` are added; nothing the duplicate guards read is touched.
    const idx = findReelEntryIndex(log.posts, CITY);
    if (idx !== -1 && verified.verification) {
      log.posts[idx] = applyReelVerification(log.posts[idx], verified);
      saveLog(log);

      // Carry the resolved permalinks onto the manifest row. The shortcode in
      // an Instagram permalink is what joins to status/social_analytics.json's
      // `url`, and that row carries the IG media id every views figure is keyed
      // by — so this is the step that makes a published reel's performance
      // attributable to a Drive file at all.
      if (postedVideo) {
        recordPublishVerification(postedVideo.id, log.posts[idx].distribution);
      }
    }

    // THE MANIFEST REACHES THE ANALYSER HERE. Everything above writes to files
    // in this repository, which the scheduled task that writes the posting
    // decision cannot see — it has a Drive connector and a Metricool connector
    // and nothing else. That is why it has reported "no publish manifest" for
    // three runs while the manifest sat complete on main. This mirrors it into
    // the Drive folder it already reads the decision file from.
    //
    // Every run rebuilds the whole file, not just this publish's row, because
    // the flagship leg of a publish is confirmed by hand HOURS later: today's
    // post is resolvable tomorrow, and a mirror that only ever appended would
    // never go back for it.
    if (postedVideo) {
      await mirrorToDrive({ posts: log.posts, igPosts, dryRun: DRY_RUN });
    }

    const { verification } = verified;
    const perBrand = (verification?.results || [])
      .map((r) => {
        const detail = r.error
          ? `error: ${r.error}`
          : (r.providers || []).map((p) => `${p.network}=${p.status}`).join(", ") || "no provider status";
        return `  ${r.label} (post ${r.postId}): ${r.verdict === "published" ? "PUBLISHED" : detail}`;
      })
      .join("\n");

    if (verification?.anyFailed) {
      // Metricool accepted the post and then did NOT publish it. The run already
      // wrote a posted-log entry, so the duplicate guards now believe this slot
      // is done — which means without an alert the slot is simply lost. This is
      // an observed publication failure, not a verification problem, so it keeps
      // reddening the run exactly as it did before.
      console.error("\n" + "!".repeat(60));
      console.error("[Verify] POST VERIFICATION FAILED");
      console.error("[Verify] Metricool reported a provider as FAILED.");
      console.error("[Verify] Check Metricool dashboard for details.");
      console.error("!".repeat(60));
      const failedRows = verified.distribution
        .filter((d) => d.verdict === "failed")
        .map((d) => `  ${d.label} ${d.network}: ${d.failureReason}`)
        .join("\n");
      await notifyDailyFailure({
        pipeline: "Reels",
        label: `${CITY} ${SLOT}`,
        outcome: OUTCOME.UNVERIFIED,
        reason:
          `Metricool accepted the post but reported a provider as FAILED.\n\n` +
          `FAILED\n${failedRows}\n\n` +
          `PER BRAND\n${perBrand}\n\n` +
          `posted-log already records this slot, so the duplicate guard will NOT retry it.`,
        remedy:
          "Open Metricool and check the post's status. If it failed to publish, post that brand manually — " +
          "the next scheduled run will treat this slot as already done.",
      });
      process.exit(1);
    }

    if (verification?.pendingRecheck) {
      // Not confirmed, and not observed to have failed either: still queued, or
      // the status call could not be read. Peter is told, because the slot may
      // yet be lost and nothing re-checks posted-log.json on a later run — but
      // the run is NOT failed. The reel is posted; an unread status cannot
      // un-post it, and a red run here would be verification breaking a
      // successful post.
      console.log(
        `::warning::[Reels] ${CITY} ${SLOT}: publication unconfirmed for ` +
        `${verification.counts.pending} pending / ${verification.counts.unknown} unreadable network(s)`
      );
      await notifyDailyFailure({
        pipeline: "Reels",
        label: `${CITY} ${SLOT}`,
        outcome: OUTCOME.UNVERIFIED,
        reason:
          `The post was accepted by Metricool, but publication could not be CONFIRMED for every network ` +
          `(${verification.counts.published} published, ${verification.counts.pending} still pending, ` +
          `${verification.counts.unknown} status unreadable).\n\n` +
          `PER BRAND\n${perBrand}\n\n` +
          `Nothing was re-posted and nothing will be: posted-log already records this slot, so the ` +
          `duplicate guard will NOT retry it.`,
        remedy:
          "Open Metricool and look at the post. Pending usually resolves on its own within a few minutes; " +
          "if a network shows an error, post that one manually.",
      });
    } else if (verification?.allVerified) {
      console.log(`[Verify] ✓ All ${verified.distribution.length} network(s) verified PUBLISHED`);
    }
  }

  console.log("\n" + "=".repeat(60));
  console.log("[AutoPoster] Done!");
  console.log("=".repeat(60));
}

/**
 * Live IG match check: download video, hash, compare against current IG posts.
 * Returns { blocked: boolean, videoPath: string | null }
 * 
 * If not blocked, keeps the downloaded file on disk so postVideo can reuse it
 * (eliminates the double-download problem).
 */
async function liveIgMatchCheck(video, igWithHashes, matchCache) {
  // Skip if we already have a cached match that's older than 30 days (already cleared)
  const cached = matchCache[video.id];
  if (cached && cached.length > 0) {
    const postedDate = parsePublishedAt(cached[0].publishedAt);
    const daysSince = (Date.now() - postedDate.getTime()) / (1000 * 60 * 60 * 24);
    if (daysSince >= 30) return { blocked: false, videoPath: null }; // Known old match, safe
  }

  // If no IG posts with hashes, can't do live check — allow it
  if (igWithHashes.filter(p => p.thumbHash).length === 0) return { blocked: false, videoPath: null };

  // Download full video for accurate matching (kept on disk for reuse)
  console.log("[LiveCheck] Downloading for IG match verification...");
  const tmpPath = join(tmpdir(), `livecheck_${video.id.slice(0, 8)}_${Date.now()}.mp4`);
  
  const buffer = await downloadVideo(video.id, video.name);
  writeFileSync(tmpPath, buffer);

  const duration = getLocalDuration(tmpPath);
  if (duration <= 0) return { blocked: false, videoPath: tmpPath };

  // Duration pre-filter: use duration when available, but include posts without duration
  // (Metricool doesn't return durationSeconds for ~55% of reels)
  const candidates = igWithHashes.filter(p => {
    if (!p.thumbHash) return false;
    // If IG post has duration, use it as a pre-filter (within 2s)
    if (p.duration) return Math.abs(p.duration - duration) <= 2;
    // If no duration data, include it — hash comparison will discriminate
    return true;
  });

  if (candidates.length === 0) return { blocked: false, videoPath: tmpPath };

  // Get frame hashes
  const driveHashes = await getVideoHashes(tmpPath, duration);
  if (driveHashes.length === 0) return { blocked: false, videoPath: tmpPath };

  // Find best match
  let bestMatch = null;
  let bestDist = 64;
  for (const ig of candidates) {
    for (const dh of driveHashes) {
      const dist = hammingDistance(dh, ig.thumbHash);
      if (dist < bestDist) {
        bestDist = dist;
        bestMatch = ig;
      }
    }
  }

  if (bestMatch && bestDist < BLOCK_THRESHOLD) {
    const postedDate = parsePublishedAt(bestMatch.publishedAt);
    const daysSince = (Date.now() - postedDate.getTime()) / (1000 * 60 * 60 * 24);
    console.log(`[LiveCheck] Hash match: dist=${bestDist}, IG post from ${daysSince.toFixed(0)} days ago`);

    // AI VISION CONFIRMATION for ambiguous zone (dist 10-17)
    // Below AI_CONFIRM_THRESHOLD (< 10) = auto-block (very high confidence)
    // Between 10-17 = ask AI vision to confirm it's truly the same property
    let confirmed = bestDist < AI_CONFIRM_THRESHOLD;
    if (!confirmed && daysSince < 30) {
      console.log(`[LiveCheck] Distance ${bestDist} is in ambiguous zone (10-17). Running AI vision confirmation...`);
      try {
        const framePaths = extractFrames(tmpPath, duration);
        if (framePaths.length > 0 && bestMatch.thumbnailUrl) {
          const visionResult = await aiVisionCompare(framePaths, bestMatch.thumbnailUrl);
          console.log(`[LiveCheck] AI vision says: same_video=${visionResult.isSame}, confidence=${visionResult.confidence}`);
          confirmed = visionResult.isSame && visionResult.confidence >= 0.7;
          // Clean up extracted frames
          framePaths.forEach(fp => { try { unlinkSync(fp); } catch {} });
        } else {
          console.log(`[LiveCheck] Could not extract frames or no thumbnail URL — skipping AI check, allowing video`);
        }
      } catch (err) {
        console.warn(`[LiveCheck] AI vision failed: ${err.message?.slice(0, 100)} — allowing video (fail-open)`);
      }
    }

    if (confirmed && daysSince < 30) {
      // Update cache with this confirmed match
      matchCache[video.id] = [{
        igPostId: bestMatch.reelId,
        publishedAt: bestMatch.publishedAt,
        caption: bestMatch.caption,
        thumbnailUrl: bestMatch.thumbnailUrl || null,
        matchMethod: bestDist < AI_CONFIRM_THRESHOLD ? "perceptual_hash_live" : "perceptual_hash_live+ai_vision",
        confidence: 1 - (bestDist / 64),
        hashDistance: bestDist,
        city: CITY,
      }];
      // Blocked — clean up the file since we won't use it
      console.log(`[LiveCheck] BLOCKED: confirmed same video (dist=${bestDist}, method=${bestDist < AI_CONFIRM_THRESHOLD ? 'hash-only' : 'hash+AI'})`);
      try { unlinkSync(tmpPath); } catch {}
      return { blocked: true, videoPath: null };
    } else if (daysSince < 30 && !confirmed) {
      console.log(`[LiveCheck] AI vision says DIFFERENT property — allowing video despite hash dist=${bestDist}`);
    }

    // If daysSince >= 30 or not confirmed, update cache but don't block
    if (confirmed) {
      matchCache[video.id] = [{
        igPostId: bestMatch.reelId,
        publishedAt: bestMatch.publishedAt,
        caption: bestMatch.caption,
        thumbnailUrl: bestMatch.thumbnailUrl || null,
        matchMethod: "perceptual_hash_live",
        confidence: 1 - (bestDist / 64),
        hashDistance: bestDist,
        city: CITY,
      }];
    }
  }

  return { blocked: false, videoPath: tmpPath };
}

/**
 * Post a single video: voiceover → caption → upload → post → log
 * 
 * Accepts an optional pre-downloaded videoPath from liveIgMatchCheck to avoid
 * downloading the same file twice.
 */
async function postVideo(video, log, igWithHashes, matchCache, existingVideoPath = null, decisionHooks = [], decisionFileAt = null) {
  let tempVideoPath;
  let finalVideoPath = null;

  // Reuse the already-downloaded file from liveIgMatchCheck if available
  if (existingVideoPath && existsSync(existingVideoPath)) {
    tempVideoPath = existingVideoPath;
    console.log("[Post] Reusing already-downloaded video from live check");
  } else {
    // Download from Drive (only if not already downloaded)
    console.log("[Post] Downloading from Drive...");
    tempVideoPath = join(tmpdir(), `autoposter_${Date.now()}.mp4`);
    const buffer = await downloadVideo(video.id, video.name);
    writeFileSync(tempVideoPath, buffer);
  }

  try {
    // ─── CONTENT DEDUPE GUARD ────────────────────────────────────────────────
    // Fingerprint what the video LOOKS like, before any processing touches it.
    //
    // The id and fileName guards only catch the same FILE. On 2026-07-31 Austin
    // published the same footage twice because it existed in Drive as two
    // separate uploads — different id, different name, identical pictures. Both
    // guards passed correctly; nothing compared the content.
    //
    // Scans every city: all cities fan out to the same accounts, so the same
    // footage under another city is still a repost. Entries predating this
    // feature carry no content_hash and are skipped, never treated as matches.
    let contentHash = null;
    if (!TEST_DELIVERY_ONLY) {
      try {
        const dur = getLocalDuration(tempVideoPath);
        contentHash = await computeContentHash(tempVideoPath, dur);
        if (!contentHash) {
          console.warn("[ContentDedupe] Could not fingerprint this video — skipping content comparison");
        } else {
          const dupe = findContentDuplicate(log, contentHash, { days: 30 });
          if (dupe && !FORCE) {
            console.log(`[ContentDedupe] ⛔ BLOCKED: content matches ${dupe.fileName} (${dupe.city}, ${dupe.timestamp}) at distance ${dupe._distance.toFixed(2)} (threshold ${CONTENT_DUP_THRESHOLD})`);
            console.log(`[ContentDedupe] Same footage, different Drive file — this is the 2026-07-31 duplicate class. Not posting.`);
            blocklistVideo(
              loadBlocklist(),
              video.id,
              video.name,
              `content duplicate of ${dupe.fileName} posted ${dupe.timestamp} (distance ${dupe._distance.toFixed(2)})`
            );
            return { contentDuplicate: true, matched: dupe.fileName };
          }
          if (dupe && FORCE) {
            console.warn(`[ContentDedupe] ⚠️ Content matches ${dupe.fileName} (distance ${dupe._distance.toFixed(2)}) but FORCE=true — posting anyway`);
          }
        }
      } catch (err) {
        // Never let fingerprinting take down a run — degrade to the existing guards.
        console.warn(`[ContentDedupe] Fingerprint failed (non-fatal): ${err.message?.slice(0, 120)}`);
      }
    }

    // Extract video overlays FIRST — needed for voiceover script generation (payment tease)
    // Must read from original downloaded video (before any re-encode)
    let videoOverlays = null;
    try {
      const overlayFrames = extractPriceCheckFrames(tempVideoPath);
      if (overlayFrames.length > 0) {
        videoOverlays = await readVideoOverlays(overlayFrames);
        overlayFrames.forEach(fp => { try { unlinkSync(fp); } catch {} });
        if (videoOverlays?.community) {
          console.log(`[Post] Video overlay community: ${videoOverlays.community}`);
        }
        if (videoOverlays?.price) {
          console.log(`[Post] Video overlay price: ${videoOverlays.price}`);
        }
        if (videoOverlays?.city) {
          console.log(`[Post] Video overlay city: ${videoOverlays.city}`);
          // Log mismatch between overlay city and run city
          const { cleanOverlayCity } = await import("./caption.js");
          const overlayClean = cleanOverlayCity(videoOverlays.city);
          const runCityName = { san_antonio: "San Antonio", austin: "Austin", dallas: "Dallas / DFW" }[CITY] || CITY;
          if (overlayClean && overlayClean.toLowerCase() !== runCityName.toLowerCase()) {
            console.log(`[Post] ⚠️ City mismatch: overlay="${overlayClean}" vs run_city="${runCityName}" — using overlay as ground truth`);
          }
        }
      }
    } catch (err) {
      console.warn(`[Post] Overlay extraction failed (non-fatal): ${err.message}`);
    }

    // Caption scan on the SOURCE frames, before any processing. Two consumers:
    // the caption-over-captions gate (a clip that already carries burned-in
    // captions must not get a second layer), and the number-honesty gate (what
    // tesseract reads on the frames joins the source figure pool the voiceover
    // script is checked against).
    let captionScan = null;
    try {
      captionScan = detectBurnedCaptions(tempVideoPath);
      if (captionScan.ocrUnavailable) {
        console.log(`::warning::[Post] Caption scan could not run: ${captionScan.say}`);
      } else if (captionScan.detected) {
        console.log(`::warning::[Post] ${captionScan.say}`);
      } else {
        console.log(`[Post] Caption scan: no burned-in captions (${captionScan.novelTexts} distinct texts / ${captionScan.textFrames} text frames)`);
      }
    } catch (err) {
      console.warn(`[Post] Caption scan failed (treated as unverifiable): ${err.message?.slice(0, 120)}`);
      captionScan = { detected: false, ocrUnavailable: true, textFrames: 0, novelTexts: 0, frameTexts: [], say: `scan failed: ${err.message?.slice(0, 80)}` };
    }

    // Voiceover pipeline (now receives videoOverlays for payment-tease script)
    console.log("[Post] Running voiceover detection...");
    // `log` is passed through so persona rotation can see this city's history
    // without re-reading posted-log.json from disk.
    const voResult = await processVoiceover(tempVideoPath, CITY, DRY_RUN, videoOverlays, {
      log,
      ocrTexts: captionScan?.frameTexts || [],
    });
    finalVideoPath = voResult.videoPath;
    const hasVoiceover = !voResult.skipped;
    // Build voiceover reason for audit trail.
    // Skip reasons: source_has_speech, whisper_error_failsafe, number_honesty_blocked
    // Add reasons: music_only_add_voiceover, silent_add_voiceover
    // (the coherence-override reasons are gone with the override itself —
    // transcribed words now always mean skip)
    let voiceoverReason = voResult.reason || "added";
    if (voResult.skipped) {
      voiceoverReason = voResult.reason || "source_has_speech";
    }
    // Store the WHOLE transcript, not the first ten words.
    //
    // The 10-word cap was fine when this field was only an audit fingerprint.
    // It is now also the voice-reference corpus for the long-form script writer
    // (src/yt-voice.js): entries where voiceover === false are Whisper capturing
    // Peter's own narration, which is the best available sample of how he
    // actually talks. Truncated to ten words they are fragments, and every one
    // of the 32 on record is unusable as a writing sample.
    //
    // Nothing reads this field positionally — buildAvoidBlock already slices to
    // 160 chars for display — so lifting the cap is safe, and the entries
    // written from here on are the ones that make the voice reference work.
    const voiceoverTranscript = voResult.detection?.transcript
      ? String(voResult.detection.transcript).trim() || null
      : null;

    // Burned-in captions: only when voiceover was added (not skipped)
    // processBurnedCaptions now returns { videoPath, captions_burned, captions_error, captions_skip_reason }
    let captionsBurned = false;
    let captionsError = null;
    let captionsSkipReason = null;
    if (hasVoiceover && voResult.audioPath && voResult.script && !DRY_RUN) {
      console.log("[Post] Burning synced captions onto video...");
      const captionResult = await processBurnedCaptions(finalVideoPath, voResult.audioPath, voResult.script, {
        captionScan,
        allowedFigures: voResult.allowedFigures || null,
      });
      captionsBurned = captionResult.captions_burned;
      captionsError = captionResult.captions_error;
      captionsSkipReason = captionResult.captions_skip_reason || null;
      if (captionResult.videoPath !== finalVideoPath) {
        // Clean up the pre-caption merged video
        cleanup(finalVideoPath);
        finalVideoPath = captionResult.videoPath;
      }
      if (captionsBurned) {
        console.log("[Post] ✓ Captions burned onto video");
      } else {
        console.warn(`[Post] Captions NOT burned (non-fatal): ${captionsSkipReason || captionsError}`);
      }
      // Clean up TTS audio file (no longer needed after caption burn)
      cleanup(voResult.audioPath);
    } else if (voResult.audioPath) {
      // Clean up TTS audio if voiceover was added but captions skipped (e.g. dry run)
      cleanup(voResult.audioPath);
    }
    // Pre-post quality check (after voiceover, before upload — may compress oversized files in-place)
    const videoToCheck = existsSync(finalVideoPath) ? finalVideoPath : tempVideoPath;
    const qcResult = await prePostQualityCheck(videoToCheck);
    if (!qcResult.ok) {
      throw new Error(`[QC] FAILED: ${qcResult.reason}`);
    }
    // Freshness pass: light re-encode to make every upload byte-unique.
    // Skip it only when something upstream has ALREADY re-encoded the video.
    //
    // NOTE ON GENERATIONS: the voiceover merge uses `-c:v copy`, so the presence
    // of a voiceover does NOT mean the video was re-encoded. Before the Metricool
    // upload, the caption burn (CRF 18) is now the only step that re-encodes —
    // quality-check.js no longer compresses, and metricool.js compresses after
    // this point. So the caption burn is the whole condition.
    const alreadyReEncoded = captionsBurned;
    const freshnessResult = applyFreshness(
      existsSync(finalVideoPath) ? finalVideoPath : tempVideoPath,
      { alreadyReEncoded, dryRun: DRY_RUN }
    );
    if (freshnessResult.applied) {
      console.log(`[Post] Freshness pass applied: trim ${freshnessResult.trimFrames}f, gain ${freshnessResult.gainDb}dB`);
    }
    // Generate caption — ASYMMETRIC CONFIDENCE for reuse
    console.log("[Post] Generating caption...");

    // THE VARIATION ENGINE decides hook style and caption length BEFORE any
    // caption is written, and the decision is recorded on the log entry below.
    // The old path chose a style inside the caption builder and threw the
    // choice away, which is why performance could never map to a decision.
    const variation = planVariation({ log });
    const captionOptions = {
      hookStyle: variation.hook_style,
      captionLength: variation.caption_length_bucket,
      // FRESH CAPTIONS ONLY. The restructure lane's job is to preserve the
      // facts of an already-published caption; pushing external preference
      // text into it would widen the untrusted-text surface onto the lane that
      // handles reruns, for no benefit — a restructured caption's hook is
      // constrained by the original, not by what is landing this week.
      decisionHooks,
    };
    let captionSource = "fresh";

    let caption;
    const cachedMatch = matchCache[video.id];

    // IS THE CACHED "ORIGINAL" ONE WE WROTE? The flagship is hand-posted from
    // this pipeline's own delivery, so the Instagram caption the matcher finds
    // for a re-run file is usually the template generated for it last time —
    // 48 of the 90 cached originals on 2026-09-18, 39 of them close enough to
    // be reused (13 with no check at all). Restructuring that returns
    // the same hook and the same second line (the rerun-decay pattern) and pads
    // the empty amenity section. Checked BEFORE the distance branches, because
    // a distance of 3 says the VIDEO is the same; it says nothing about who
    // wrote the words. See caption-provenance.js.
    //
    // The match still does its other job — the duplicate guard upstream read it
    // long before this point. Only the caption-reuse reading of it is refused.
    const ownFingerprints = cachedMatch?.[0]?.caption ? botCaptionFingerprints(cachedMatch[0].caption) : [];
    let originalRefused = null;

    if (ownFingerprints.length > 0) {
      originalRefused = "bot_authored";
      console.log(`[Post] Matched caption is this pipeline's OWN earlier output (${ownFingerprints.join(", ")}) — not an original. Generating fresh caption.`);
      caption = await generateCaption(CITY, videoOverlays, captionOptions);
    } else if (cachedMatch && cachedMatch.length > 0 && cachedMatch[0].caption) {
      const matchDist = cachedMatch[0].hashDistance ?? Math.round((1 - (cachedMatch[0].confidence || 0)) * 64);
      const matchCaption = cachedMatch[0].caption;
      const cityMismatch = captionCityMismatch(matchCaption, CITY);

      if (cityMismatch) {
        console.log(`[Post] Matched caption references a DIFFERENT city — generating fresh caption`);
        caption = await generateCaption(CITY, videoOverlays, captionOptions);
      } else if (matchDist < CAPTION_AUTO_REUSE_THRESHOLD) {
        // Distance 0-4: extremely high confidence, auto-reuse
        console.log(`[Post] Very high-confidence match (dist: ${matchDist} < ${CAPTION_AUTO_REUSE_THRESHOLD}) — restructuring original caption`);
        captionSource = "restructured";
        caption = await generateCaptionFromOriginal(matchCaption, CITY, null, { hookStyle: variation.hook_style });
      } else if (matchDist < CAPTION_REUSE_THRESHOLD) {
        // Distance 5-9: needs AI vision confirmation before reusing caption
        // (wrong caption = publishing another property's details = very bad)
        console.log(`[Post] Near-threshold match (dist: ${matchDist}) — running AI vision before caption reuse...`);
        let visionConfirmed = false;
        try {
          const matchThumb = cachedMatch[0].thumbnailUrl;
          if (matchThumb && existsSync(tempVideoPath)) {
            const vidDuration = getLocalDuration(tempVideoPath);
            const framePaths = await extractFrames(tempVideoPath, vidDuration);
            if (framePaths.length > 0) {
              const visionResult = await aiVisionCompare(framePaths, matchThumb);
              visionConfirmed = visionResult.isSame === true && (visionResult.confidence || 0) >= 0.7;
              console.log(`[Post] AI vision for caption reuse: isSame=${visionResult.isSame}, confidence=${visionResult.confidence}`);
              // Clean up frame files
              for (const fp of framePaths) { try { unlinkSync(fp); } catch {} }
            }
          } else {
            console.log(`[Post] No thumbnail or video for AI vision check — skipping caption reuse`);
          }
        } catch (err) {
          console.warn(`[Post] AI vision check failed: ${err.message} — skipping caption reuse`);
        }
        if (visionConfirmed) {
          console.log(`[Post] AI confirms same property — restructuring original caption`);
          captionSource = "restructured";
          caption = await generateCaptionFromOriginal(matchCaption, CITY, null, { hookStyle: variation.hook_style });
        } else {
          console.log(`[Post] AI did NOT confirm same property — generating fresh caption (safety)`);
          caption = await generateCaption(CITY, videoOverlays, captionOptions);
        }
      } else {
        // Distance 10+: not confident enough to reuse caption
        console.log(`[Post] Match distance ${matchDist} >= ${CAPTION_REUSE_THRESHOLD} — not confident enough to reuse caption, generating fresh`);
        caption = await generateCaption(CITY, videoOverlays, captionOptions);
      }
    } else {
      console.log("[Post] No original caption found — generating fresh");
      caption = await generateCaption(CITY, videoOverlays, captionOptions);
    }

    // Log full caption in DRY_RUN mode for testing/approval
    if (caption && DRY_RUN) {
      console.log("[DRY_RUN] ═══════ GENERATED CAPTION ═══════");
      console.log(caption);
      console.log("[DRY_RUN] ═══════ END CAPTION ═══════");
      console.log(`[DRY_RUN] Caption length: ${caption.length} chars`);
      console.log(`[DRY_RUN] Community KB used: ${videoOverlays?.community || 'NONE (no match)'}`);
    }

    // Price-consistency check: verify caption price against video overlay text
    // Video text is ground truth — original IG captions go stale when builders change prices
    if (caption && !DRY_RUN) {
      try {
        const priceResult = await runPriceConsistencyCheck(tempVideoPath, caption, null, videoOverlays);
        if (priceResult.corrected) {
          console.log(`[Post] ⚠️ Price corrected: ${priceResult.log}`);
          caption = priceResult.caption;
        }
      } catch (err) {
        console.warn(`[Post] Price check failed (non-fatal): ${err.message}`);
      }
    }

    // ─── HOOK PLATE: the chosen hook, on the video's first 3 seconds ─────────
    // The plate half of the variation engine's decision. The text is the
    // caption's own first line — the same words, on a second surface — burned
    // with the trial path's plate renderer at the source's own dimensions.
    // Gated (source with burned text, unverifiable scan, unfit line) and
    // self-checked; a failed burn degrades to the un-plated video, never to a
    // lost slot. See src/reel-hook-burn.js for the rules.
    let hookPlate = { burned: false, reason: "not_attempted", text: null, hold_seconds: null };
    if (caption && !DRY_RUN && !TEST_DELIVERY_ONLY) {
      const videoForPlate = existsSync(finalVideoPath) ? finalVideoPath : tempVideoPath;
      hookPlate = await burnHookPlate(videoForPlate, caption, { captionScan });
      if (hookPlate.burned && hookPlate.videoPath) {
        if (videoForPlate !== tempVideoPath) cleanup(videoForPlate);
        finalVideoPath = hookPlate.videoPath;
        console.log(`[Post] ✓ Hook plate burned: "${hookPlate.text}" (first ${hookPlate.hold_seconds}s)`);
      } else {
        console.log(`[Post] Hook plate NOT burned (non-fatal): ${hookPlate.reason}`);
      }
    } else if (caption && DRY_RUN) {
      const preview = plateTextFromCaption(caption);
      hookPlate = { burned: false, reason: "dry_run", text: preview.text, hold_seconds: null };
      console.log(`[DRY_RUN] Hook plate would ${preview.text ? `burn: "${preview.text}"` : `be skipped: ${preview.reason}`}`);
    }

    // Upload to Metricool (compress once, reuse across all brands)
    console.log("[Post] Uploading to Metricool...");
    const videoToUpload = existsSync(finalVideoPath) ? finalVideoPath : tempVideoPath;

    let mediaUrl;
    let prefetched = null;
    if (DRY_RUN || TEST_DELIVERY_ONLY) {
      mediaUrl = "https://test-delivery-placeholder.example.com/video.mp4";
      console.log(`[Post] ${TEST_DELIVERY_ONLY ? "TEST_DELIVERY_ONLY" : "DRY RUN"} — skipping Metricool upload`);
    } else if (!METRICOOL_ENABLED) {
      mediaUrl = null;
      console.log("[Post] Metricool switched off — skipping upload (the reel goes to Drive for a native post)");
    } else {
      const uploadBuffer = readFileSync(videoToUpload);
      const uploadResult = await uploadVideoToMetricool(uploadBuffer, video.name);
      mediaUrl = uploadResult.hostedUrl;
      prefetched = uploadResult.prefetched;
    }

    // BELT-AND-SUSPENDERS: Re-check the LIVE remote posted-log before posting.
    // This catches races where another workflow run posted after our checkout.
    if (!DRY_RUN && !TEST_DELIVERY_ONLY) {
      const remotePostConflict = await checkRemoteLog(CITY, SLOT);
      if (remotePostConflict) {
        console.log(`[Post] ABORT — remote posted-log shows ${CITY} was already posted in the last 20h (race detected). Exiting cleanly.`);
        process.exit(0);
      }
    }

    // Post to ALL brands (multi-IG fan-out)
    // Manual-assist: skip Instagram on main brand — owner posts natively for FB crosspost + merged views
    let result = { brands: [], platforms: "skipped (TEST_DELIVERY_ONLY)" };
    if (TEST_DELIVERY_ONLY) {
      console.log("[Post] TEST_DELIVERY_ONLY — skipping createPost (no social posts will be made)");
    } else if (!METRICOOL_ENABLED) {
      result = { brands: [], platforms: "none via Metricool (switched off) — main IG posted natively from Drive" };
      console.log("[Post] Metricool switched off — no satellite fan-out; delivering to Drive only");
    } else {
      console.log("[Post] Creating post on all brands (main IG withheld for manual post)...");
      result = await createPost(mediaUrl, caption, { dryRun: DRY_RUN, prefetched, mainBrandSkipIG: true });
    }

    // MANUAL-ASSIST DELIVERY: upload finished video to Drive and notify owner
    // NO auto-publish fallback — main IG is NEVER posted via Metricool (owner posts natively)
    // Delivery is bulletproof: 3x retries + email backup + manifest fallback
    let deliveryResult = null;
    if (!DRY_RUN) {
      try {
        const driveToken = await getAccessToken();
        deliveryResult = await deliverToOwner(driveToken, videoToUpload, CITY, caption);
        console.log(`[Delivery] ✓ Delivered successfully`);
      } catch (err) {
        // deliverToOwner already retries 3x internally and sends email backup.
        // If we're here, BOTH channels failed — workflow exits red.
        console.error(`[Delivery] CRITICAL FAILURE — all channels exhausted: ${err.message}`);
        console.error(`[Delivery] Video is preserved in Drive "Ready to Post" folder (manifest written).`);
        console.error(`[Delivery] Main IG will NOT be auto-published — owner must post natively.`);
        // deliverToOwner's own two channels are gone, so this alert is a third
        // attempt down the same wire and may well fail too — the annotation is
        // then the only record, which is why notifyDailyFailure always emits one.
        await notifyDailyFailure({
          pipeline: "Reels",
          label: `${CITY} ${SLOT}`,
          outcome: OUTCOME.DELIVERY_FAILED,
          reason:
            `The ${CITY} reel posted to the satellite accounts but could NOT be delivered for main Instagram: ${err.message}. ` +
            `The finished video is in the Drive "Ready to Post" folder with a manifest beside it.`,
          remedy:
            "Open Drive → \"Ready to Post\", take the newest video and its manifest, and post it natively on main Instagram.",
          detail: err.stack,
        });
        // Exit with non-zero so GitHub Actions shows red X (owner gets email alert from GitHub)
        process.exitCode = 1;
      }
    }

    // Record in log (skip in dry-run mode and TEST_DELIVERY_ONLY mode)
    if (!DRY_RUN && !TEST_DELIVERY_ONLY) {
      const brandSummary = result.brands
        ? result.brands.filter(b => b.ok).map(b => b.label).join(", ")
        : "unknown";
      // Compute spoken_city for audit trail
      const { cleanOverlayCity: _cleanCity } = await import("./caption.js");
      const _spokenCity = _cleanCity(videoOverlays?.city) || ({ san_antonio: "San Antonio", austin: "Austin", dallas: "Dallas / DFW" }[CITY] || CITY);
      recordPost(log, {
        driveFileId: video.id,
        fileName: video.name,
        city: CITY,
        slot: SLOT,
        spoken_city: _spokenCity,
        caption,
        voiceover: hasVoiceover,
        voiceover_reason: voiceoverReason,
        // The gate's own sentence, when a gate spoke — "voiceover skipped:
        // source has speech (12 words transcribed)". Skips are LOUD: the record
        // must say what was skipped and why, never leave a silent false.
        voiceover_note: voResult.note || null,
        voiceover_transcript: voiceoverTranscript,
        // Persisted so the next run for this city can avoid repeating the persona
        voiceover_persona: voResult.persona || null,
        // Number-honesty audit: attempts, any figures blocked, whether the
        // hand-written fallback had to serve.
        number_honesty: voResult.honesty || null,
        // Perceptual fingerprint of the ORIGINAL footage (pre-processing) so
        // future runs can detect the same content re-uploaded under a new
        // Drive id / fileName. Null when fingerprinting failed.
        content_hash: contentHash,
        captions_burned: captionsBurned,
        captions_error: captionsError,
        captions_skip_reason: captionsSkipReason,
        // What the caption scan saw on the source frames (frame texts elided —
        // the verdict and its two counts are the auditable part).
        caption_scan: captionScan
          ? { detected: captionScan.detected, ocr_unavailable: captionScan.ocrUnavailable, text_frames: captionScan.textFrames, novel_texts: captionScan.novelTexts }
          : null,
        freshness: freshnessResult.applied ? "re_encoded" : freshnessResult.reason,
        // THE LEARNING LOOP'S TAGS: every decision that shaped this post, so
        // the weekly learn step can map performance back to choices instead of
        // guessing from the published caption. Length applies to fresh
        // captions only — a restructured caption preserves the original's
        // facts and was never subject to the length rotation.
        // The plate outcome, both as its own audit block and as a learn-step
        // axis on `generation`. burned:false always carries the gate's reason.
        hook_plate: {
          burned: hookPlate.burned,
          reason: hookPlate.reason || null,
          text: hookPlate.text || null,
          hold_seconds: hookPlate.hold_seconds ?? null,
        },
        generation: {
          engine: variation.engine,
          hook_style: variation.hook_style,
          hook_style_source: variation.hook_style_source,
          excluded_style: variation.excluded_style,
          hook_plate_burned: hookPlate.burned,
          caption_source: captionSource,
          caption_length_bucket: captionSource === "fresh" ? variation.caption_length_bucket : null,
          caption_length_source: captionSource === "fresh" ? variation.caption_length_source : "restructured",
          brief_generated_at: variation.brief_generated_at,
          // WHICH decision file shaped this caption, and how much of it landed.
          // 0 on every path where the file is missing, stale, unreadable, the
          // wrong schema, empty after sanitizing, switched off, or the caption
          // was restructured rather than written fresh.
          decision_hooks: captionSource === "fresh" ? decisionHooks.length : 0,
          decision_file_at: decisionFileAt,
          // Present only when a cached original was REFUSED as a caption source
          // — so "fresh because nothing matched" and "fresh because the match
          // was our own template" stay distinguishable in the log.
          original_refused: originalRefused || undefined,
          topic: {
            price_overlay: !!videoOverlays?.price,
            // TRUE ONLY ON A REAL KNOWLEDGE-BASE MATCH — the same lookup the
            // caption lane made, so the two cannot disagree. Until 2026-09-18
            // this was `!!videoOverlays?.community`: "the OCR read a string".
            // That reading is kept, under its honest name, on the next line.
            // Rows WITHOUT `overlay_community` predate the fix and their
            // community_kb must not be read as a KB match.
            community_kb: !!matchCommunityForVideo(CITY, videoOverlays),
            overlay_community: !!videoOverlays?.community,
          },
        },
        platforms: METRICOOL_ENABLED ? ["tiktok", "youtube", "satellite_ig"] : [],
        metricool: METRICOOL_ENABLED ? "on" : "off",
        mainIgDelivery: deliveryResult ? "delivered" : "delivery_failed_owner_must_post",
        deliveryDriveLink: deliveryResult?.driveLink || null,
        brands: brandSummary,
        success: true,
      });

      // THE PUBLISH MANIFEST. posted-log is the duplicate-guard's record and
      // its shape is owned by that job; this is a separate, narrow trace whose
      // only purpose is letting a later analysis walk from a reel back to the
      // Drive file that produced it. Written here, beside recordPost, so the
      // two cannot disagree about whether a publish happened.
      recordPublish({
        driveFileId: video.id,
        fileName: video.name,
        market: CITY,
        // OCR'd off the source frames; absent far more often than present, and
        // null when absent rather than defaulted to the city.
        community: videoOverlays?.community || null,
        caption,
        slot: SLOT,
        runId: process.env.GITHUB_RUN_ID || null,
        brands: result.brands || [],
      });
    } else if (TEST_DELIVERY_ONLY) {
      console.log("[Post] TEST_DELIVERY_ONLY — skipping posted-log entry (this is a test, not a real post)");
    } else {
      console.log("[Post] DRY RUN — skipping log entry");
    }
    console.log(`[Post] ✓ Successfully posted ${video.name}`);
    if (result.platforms) console.log(`[Post] ✓ Brands: ${result.platforms}`);
    if (hasVoiceover) console.log("[Post] ✓ Voiceover added");
    console.log(`[Post] ✓ Caption (${caption.length} chars): ${caption.slice(0, 100)}...`);
    // Return post IDs for verification
    return result;
  } finally {
    cleanup(tempVideoPath);
    if (finalVideoPath && finalVideoPath !== tempVideoPath) {
      cleanup(finalVideoPath);
    }
  }
}

/**
 * Parse Metricool's publishedAt format: { dateTime: "2026-07-10T02:16:11", timezone: "Europe/Madrid" }
 */
function parsePublishedAt(publishedAt) {
  if (!publishedAt) return new Date(0);
  if (typeof publishedAt === "string") return new Date(publishedAt);
  if (publishedAt.dateTime) {
    // Metricool returns dateTime in the specified timezone
    // For comparison purposes, treat as UTC (close enough for 30-day window)
    return new Date(publishedAt.dateTime + "Z");
  }
  return new Date(0);
}

// Run
//
// The backstop for everything the steps above did not catch — a dead Drive
// token, an unreadable log, a bug. A red run is not a notification; this is.
main().catch(async err => {
  console.error("[AutoPoster] Fatal error:", err);
  await notifyDailyFailure({
    pipeline: "Reels",
    label: `${CITY} ${SLOT}`,
    outcome: OUTCOME.FAILED,
    reason: `Unhandled failure: ${err.message}`,
    remedy: remedyFor(err),
    detail: err.stack,
  });
  process.exit(1);
});
