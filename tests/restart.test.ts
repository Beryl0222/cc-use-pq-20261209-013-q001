import assert from "node:assert/strict";
import test from "node:test";
import { screen } from "../src/station/eligibility.js";
import { frameBytes } from "../src/wire/frames.js";
import {
  capture, encode, epoch, open, plan, session, sky, streak, sync, close,
} from "./support.js";

const E = epoch;

function pine(bytes: Buffer, width = 1, night = plan()) {
  return screen(capture("Pine", bytes, width, night), night.stations.find(s => s.id === "Pine")!, night);
}

test("a verifiable restart starts an independent segment with fresh sequence and tick spaces", () => {
  const bytes = encode(
    open(),
    ...session(E, 2000, "early"),
    open(),
    ...session(E + 6000, 2100, "late"),
  );
  const file = capture("Pine", bytes);
  assert.equal(file.complete, true);
  assert.equal(file.restarts, 1);
  assert.deepEqual(file.segments, [
    { index: 0, closeSeq: 5, complete: true },
    { index: 1, closeSeq: 5, complete: true },
  ]);
  assert.deepEqual(file.faults, []);
  assert.deepEqual(
    file.accepted.map(entry => [entry.segment, entry.record.seq]),
    [[0, 1], [0, 2], [0, 3], [0, 4], [0, 5], [1, 1], [1, 2], [1, 3], [1, 4], [1, 5]],
  );

  const report = pine(bytes);
  assert.deepEqual(report.clocks.map(clock => [clock.segment, clock.anchors.length]), [[0, 2], [1, 2]]);
  assert.deepEqual(report.sightings.map(item => [item.id, item.segment, item.state]), [
    ["Pine:3", 0, "eligible"],
    ["Pine:1:3", 1, "eligible"],
  ]);
});

test("restarted local ticks never share the previous segment's clock calibration", () => {
  const bytes = encode(
    open(),
    ...session(E, 2000),
    open(),
    // Local tick 2000 again, but the boot anchor is 6000 ms later: it must map
    // to UTC 8000 rather than reusing session zero's UTC 2000.
    ...session(E + 6000, 2000),
  );
  const report = pine(bytes);
  const [first, second] = report.sightings;
  assert.equal(first.clock.status, "calibrated");
  assert.equal(second.clock.status, "calibrated");
  if (first.clock.status === "calibrated" && second.clock.status === "calibrated") {
    assert.equal(first.clock.centerMs, E + 2000);
    assert.equal(second.clock.centerMs, E + 8000);
  }
  assert.equal(second.clock.evidence.every(ref => ref.span.from > first.evidence.streak.span.from), true);
});

test("an unfinished old segment stays queryable while the complete new segment stands alone", () => {
  const bytes = encode(
    open(),
    sync(1, 0, E, 4), sky(2, 0, 5000), streak(3, 2000, "partial"), sync(4, 5000, E + 5000, 4),
    open(),
    ...session(E + 6000, 2100, "fresh"),
  );
  const file = capture("Pine", bytes);
  assert.equal(file.complete, false);
  assert.deepEqual(file.segments.map(segment => segment.complete), [false, true]);
  assert.deepEqual(file.faults.map(fault => fault.code), ["missing_close"]);
  const report = pine(bytes);
  assert.deepEqual(report.sightings.map(item => [item.id, item.state]), [
    ["Pine:3", "incomplete_capture"],
    ["Pine:1:3", "eligible"],
  ]);
});

test("re-delivering the identical segment adds no observations and keeps first evidence", () => {
  const first = session(E, 2000, "arc");
  const bytes = encode(
    open(), ...first,
    open(), ...first,
    open(), ...session(E + 6000, 2100, "new"),
  );
  const file = capture("Pine", bytes);
  assert.equal(file.complete, true);
  assert.equal(file.restarts, 1);
  assert.equal(file.repeats, 5);
  assert.equal(file.accepted.filter(entry => entry.record.type === "streak").length, 2);
  const report = pine(bytes);
  assert.deepEqual(report.sightings.map(item => item.id), ["Pine:3", "Pine:1:3"]);
});

test("contradictory copies of one segment cannot both be verified but remain readable", () => {
  const bytes = encode(
    open(),
    sync(1, 0, E, 4), sky(2, 0, 5000), streak(3, 2000, "arc"),
    sync(4, 5000, E + 5000, 4), close(5, 5000),
    open(),
    sync(1, 0, E, 4), sky(2, 0, 5000), streak(3, 2001, "arc"),
    sync(4, 5000, E + 5000, 4), close(5, 5000),
  );
  const file = capture("Pine", bytes);
  assert.equal(file.complete, false);
  assert.equal(file.restarts, 0);
  assert.equal(file.faults[0].code, "segment_conflict");
  assert.equal(file.accepted.some(entry => entry.record.type === "streak"), false);
  const copies = file.quarantined.filter(entry => entry.record.type === "streak");
  assert.equal(copies.length, 2);
  assert.notEqual(copies[0].evidence.span.sha256, copies[1].evidence.span.sha256);
  assert.deepEqual(copies.map(copy => copy.record.seq), [3, 3]);
  assert.deepEqual(copies.map(copy => copy.segment), [0, 0]);
  assert.deepEqual(pine(bytes).sightings, []);
});

test("a tail-only re-delivery repairs the prior session without forging a restart", () => {
  const head = encode(
    open(), sync(1, 0, E, 4), sky(2, 0, 5000), streak(3, 2000, "arc"), sync(4, 5000, E + 5000, 4),
  );
  const tail = encode(open(), close(5, 5000));
  const file = capture("Pine", Buffer.concat([head, tail]));
  assert.equal(file.restarts, 0);
  assert.equal(file.complete, true);
  assert.deepEqual(file.faults, []);
  assert.deepEqual(file.accepted.map(entry => entry.segment), [0, 0, 0, 0, 0]);
});

test("restart markers and first frames crossing chunk boundaries match a whole-file read", () => {
  const bytes = encode(open(), ...session(E, 2000), open(), ...session(E + 6000, 2100));
  const reference = capture("Pine", bytes, 4096);
  for (const width of [1, 2, 3, 5, 7, 11, 13]) {
    const split = capture("Pine", bytes, width);
    assert.equal(split.digest, reference.digest);
    assert.deepEqual(
      split.accepted.map(entry => [entry.segment, entry.record.seq, entry.evidence.span.from]),
      reference.accepted.map(entry => [entry.segment, entry.record.seq, entry.evidence.span.from]),
    );
    assert.deepEqual(split.segments, reference.segments);
    assert.deepEqual(pine(bytes, width).sightings.map(item => [item.id, item.state]),
      pine(bytes, 4096).sightings.map(item => [item.id, item.state]));
  }
});

test("a damaged open frame cannot reset the counters", () => {
  const good = encode(open(), ...session(E, 2000));
  const brokenOpen = frameBytes(1, { type: "open", station: "Pine", night: "other-night", device: "cam" });
  const after = encode(sync(1, 0, E + 6000, 4), close(2, 100));
  const file = capture("Pine", Buffer.concat([good, brokenOpen, after]));
  assert.equal(file.restarts, 0);
  assert.ok(file.faults.some(fault => fault.code === "wrong_capture"));
  assert.ok(file.faults.some(fault => fault.code === "sequence_conflict" || fault.code === "after_close"));
});

test("records without a restart keep the original single-segment rules and identifiers", () => {
  const bytes = encode(
    open(), sync(1, 0), sky(2, 0, 10000), streak(3, 2000), sync(4, 10000), close(5),
  );
  const file = capture("Pine", bytes);
  assert.equal(file.restarts, 0);
  assert.deepEqual(file.segments, [{ index: 0, closeSeq: 5, complete: true }]);
  assert.deepEqual(file.accepted.map(entry => entry.segment), [0, 0, 0, 0, 0]);
  assert.equal(pine(bytes).sightings[0].id, "Pine:3");
});
