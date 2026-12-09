import assert from "node:assert/strict";
import test from "node:test";
import { exposure } from "../src/analysis/exposure.js";
import { screen } from "../src/station/eligibility.js";
import { capture, encode, epoch, open, plan, session, sky, streak, sync, close } from "./support.js";

const E = epoch;
const night = plan();
const station = night.stations.find(s => s.id === "Pine")!;

test("byte-identical sky frames in two sessions both count within their own segment", () => {
  // The sky frame in both sessions is byte-identical (same tick/endTick/cloud),
  // but the sync anchors differ, so these are two genuine sessions.
  const sharedSky = sky(2, 0, 5000);
  const bytes = encode(
    open(),
    sync(1, 0, E, 4), sharedSky, streak(3, 2000, "early"),
    sync(4, 5000, E + 5000, 4), close(5, 5000),
    open(),
    sync(1, 0, E + 6000, 4), sharedSky, streak(3, 2000, "late"),
    sync(4, 5000, E + 11000, 4), close(5, 5000),
  );
  const file = capture("Pine", bytes);
  assert.equal(file.restarts, 1);
  assert.equal(file.accepted.filter(e => e.record.type === "sky").length, 2);
  assert.deepEqual(file.accepted.filter(e => e.record.type === "sky").map(e => e.segment), [0, 1]);
  const report = screen(file, station, night);
  assert.deepEqual(report.sightings.map(s => [s.id, s.state]), [
    ["Pine:3", "eligible"],
    ["Pine:1:3", "eligible"],
  ]);
  const cover = exposure(file, station, night, report.clocks);
  assert.equal(cover.status, "measured");
  assert.ok(cover.exposureMs > 0);
});

test("a re-delivery after two genuine sessions merges into the latest matching session", () => {
  const first = session(E, 2000, "a");
  const second = session(E + 6000, 2000, "b");
  // Third delivery replays session two's exact frames (its seq-one bytes match
  // segment one, not segment zero), so it must not spawn a third segment.
  const bytes = encode(open(), ...first, open(), ...second, open(), ...second);
  const file = capture("Pine", bytes);
  assert.equal(file.restarts, 1);
  assert.equal(file.segments.length, 2);
  assert.equal(file.repeats, 5);
  assert.equal(file.complete, true);
  assert.deepEqual(file.accepted.map(e => e.segment), [
    0, 0, 0, 0, 0, 1, 1, 1, 1, 1,
  ]);
});

test("an incomplete segment contributes no exposure while a sealed segment does", () => {
  const bytes = encode(
    open(),
    sync(1, 0, E, 4), sky(2, 0, 5000), streak(3, 2000, "partial"), sync(4, 5000, E + 5000, 4),
    open(),
    ...session(E + 6000, 2000, "fresh"),
  );
  const file = capture("Pine", bytes);
  assert.equal(file.complete, false);
  const report = screen(file, station, night);
  const cover = exposure(file, station, night, report.clocks);
  // Whole-capture exposure stays provisional while any segment is unfinished.
  assert.equal(cover.status, "incomplete");
  assert.deepEqual(report.sightings.map(s => s.state), ["incomplete_capture", "eligible"]);
});
