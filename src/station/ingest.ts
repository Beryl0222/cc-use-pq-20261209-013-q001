import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { FrameReader, type Span, type WireEvent } from "../wire/frames.js";
import { parseRecord, type CaptureEntry, type CaptureRecord, type NightPlan } from "./schema.js";

export interface CaptureFault {
  code: string;
  span?: Span;
  seq?: number;
  message?: string;
}

export interface Evidence {
  station: string;
  span: Span;
}

export interface Entry<T extends CaptureEntry = CaptureEntry> {
  segment: number;
  record: T;
  evidence: Evidence;
}

export interface SegmentSummary {
  index: number;
  closeSeq: number | null;
  complete: boolean;
}

export interface Capture {
  station: string;
  device: string | null;
  bytes: number;
  digest: string;
  closeSeq: number | null;
  restarts: number;
  segments: SegmentSummary[];
  complete: boolean;
  accepted: Entry[];
  /** Contradictory copies stay out of the pipeline but remain readable here. */
  quarantined: Entry[];
  repeats: number;
  faults: CaptureFault[];
}

const MAX_CAPTURE_BYTES = 128 * 1024 * 1024;
const MAX_CAPTURE_EVENTS = 100_000;

type OpenRecord = Extract<CaptureRecord, { type: "open" }>;

/**
 * A segment is one device session. A camera restart opens a new segment whose
 * sequence numbers and millisecond ticks start over. Deliveries carrying the
 * same session merge into one segment, matched by their original frame bytes.
 */
class SegmentState {
  readonly frames = new Map<number, Entry>();
  /** All contradictory copies of a disputed slot, newest last. */
  readonly quarantined = new Map<number, Entry[]>();
  readonly conflicts = new Set<number>();
  faulty = false;
  closeSeq: number | null = null;

  constructor(
    readonly index: number,
    readonly open: OpenRecord,
    readonly openSpan: Span,
  ) {}

  /** A sealed segment carries a close frame and no unresolved faults. */
  get sealed(): boolean {
    return this.closeSeq !== null && !this.faulty;
  }
}

/** One contiguous run of frames submitted between two open markers. */
class Delivery {
  readonly accepted = new Map<number, Entry>();
  highestSeq = 0;
  furthestTick = 0;
  closeSeq: number | null = null;
  segmentIndex: number | null = null;

  constructor(readonly open: OpenRecord, readonly openSpan: Span) {}
}

export class StationCapture {
  private readonly deliveries: Delivery[] = [];
  private readonly segments: SegmentState[] = [];
  /** Original frame bytes mapped to every segment that legitimately holds them. */
  private readonly frameIndex = new Map<string, Set<number>>();
  private current: Delivery | undefined;
  private closeSeq: number | null = null;
  private repeats = 0;
  private readonly faults: CaptureFault[] = [];
  private readonly frameReader: FrameReader;
  private readonly inputHash = createHash("sha256");
  private bytes = 0;
  private eventCount = 0;
  private final: Capture | undefined;

  constructor(readonly expectedStation: string, readonly plan: NightPlan) {
    if (!plan.stations.some(station => station.id === expectedStation)) {
      throw new Error("unknown capture station: " + expectedStation);
    }
    this.frameReader = new FrameReader(event => this.receive(event));
  }

  private receive(event: WireEvent): void {
    if (++this.eventCount > MAX_CAPTURE_EVENTS) {
      throw new Error("capture has too many records or faults");
    }
    if (event.type === "fault") {
      this.faults.push({ code: event.code, span: event.span });
      return;
    }
    let record: CaptureRecord;
    try {
      record = parseRecord(event.kind, event.value);
    } catch (error) {
      this.faults.push({ code: "schema", message: (error as Error).message, span: event.span });
      return;
    }
    if (record.type === "open") {
      this.open(record, event.span);
      return;
    }
    if (!this.current) {
      this.faults.push({ code: "missing_open", span: event.span, seq: record.seq });
      return;
    }
    this.append(record, event.span);
  }

  private open(record: OpenRecord, span: Span): void {
    if (record.station !== this.expectedStation || record.night !== this.plan.night) {
      this.faults.push({ code: "wrong_capture", span });
      return;
    }
    // A verifiable open starts a fresh delivery. When a delivery already
    // exists it is the restart boundary: sequence and tick may start over.
    this.current = new Delivery(record, span);
    this.deliveries.push(this.current);
  }

  /** Decide which logical segment a delivery's first data frame belongs to. */
  private bind(delivery: Delivery, record: CaptureEntry, hash: string): number {
    if (this.segments.length === 0) {
      const first = new SegmentState(0, delivery.open, delivery.openSpan);
      this.segments.push(first);
      delivery.segmentIndex = 0;
      return 0;
    }
    const holders = this.frameIndex.get(hash);
    if (holders && holders.size > 0) {
      // Exact original bytes already verified inside a session: even a
      // sequence-one frame is then a re-delivery, not a restart. Identical
      // frames can legitimately recur across sessions, so prefer the latest:
      // a re-delivery arrives after the session it copies.
      delivery.segmentIndex = Math.max(...holders);
      return delivery.segmentIndex;
    }
    if (record.seq === 1) {
      // A verifiable fresh start (the counters begin again at sequence one)
      // opens a new device session; its clock and sequence space are its own.
      const segment = new SegmentState(this.segments.length, delivery.open, delivery.openSpan);
      this.segments.push(segment);
      delivery.segmentIndex = segment.index;
      return segment.index;
    }
    // An unseen tail with no sequence-one header can only repair the most
    // recent session: a restarted device always begins again at one.
    delivery.segmentIndex = this.segments.length - 1;
    return delivery.segmentIndex;
  }
  private quarantine(
    delivery: Delivery, record: CaptureEntry, span: Span, code: string, firstFrom: number,
  ): void {
    if (delivery.segmentIndex === null) {
      this.faults.push({ code, span, seq: record.seq });
      return;
    }
    const segmentIndex = delivery.segmentIndex;
    this.faults.push({
      code, span, seq: record.seq,
      message: "first frame at byte " + firstFrom,
    });
    const segment = this.segments[segmentIndex];
    segment.faulty = true;
    segment.conflicts.add(record.seq);
    const entry: Entry = {
      segment: segmentIndex,
      record,
      evidence: { station: this.expectedStation, span },
    };
    const copies = segment.quarantined.get(record.seq) ?? [];
    copies.push(entry);
    segment.quarantined.set(record.seq, copies);
    const holders = this.frameIndex.get(span.sha256) ?? new Set<number>();
    holders.add(segmentIndex);
    this.frameIndex.set(span.sha256, holders);
  }

  private append(record: CaptureEntry, span: Span): void {
    const delivery = this.current!;
    const hash = span.sha256;
    const before = delivery.accepted.get(record.seq);
    if (before) {
      if (before.evidence.span.sha256 === hash) {
        this.repeats++;
      } else {
        this.quarantine(delivery, record, span, "sequence_conflict", before.evidence.span.from);
      }
      return;
    }
    if (delivery.closeSeq !== null) {
      this.faults.push({ code: "after_close", span, seq: record.seq });
      return;
    }
    if (delivery.segmentIndex === null) {
      this.bind(delivery, record, hash);
    }
    const segmentIndex = delivery.segmentIndex!;
    const boundSegment = this.segments[segmentIndex];
    // A re-delivery that joins an existing session may begin after the frames
    // already held there; its first frame therefore establishes the baseline.
    const continuing = delivery.accepted.size > 0;
    if (record.seq <= delivery.highestSeq) {
      this.faults.push({ code: "late_sequence", span, seq: record.seq });
      boundSegment.faulty = true;
      return;
    }
    if (record.tick < delivery.furthestTick) {
      this.faults.push({ code: "clock_reversed", span, seq: record.seq });
      boundSegment.faulty = true;
      return;
    }
    if (continuing && record.seq !== delivery.highestSeq + 1) {
      this.faults.push({
        code: "sequence_gap", span, seq: record.seq,
        message: "expected " + (delivery.highestSeq + 1),
      });
      boundSegment.faulty = true;
    }

    const segment = this.segments[segmentIndex];
    const entry: Entry = {
      segment: segmentIndex,
      record,
      evidence: { station: this.expectedStation, span },
    };
    delivery.accepted.set(record.seq, entry);
    delivery.highestSeq = record.seq;
    delivery.furthestTick = record.tick;
    if (record.type === "close") {
      delivery.closeSeq = record.seq;
    }

    const holders = this.frameIndex.get(hash);
    if (holders?.has(segmentIndex)) {
      // Identical original bytes already admitted for this session: a
      // resubmission never adds observations.
      this.repeats++;
      return;
    }
    const prior = segment.frames.get(record.seq);
    if (prior) {
      // Same slot inside one session, different original bytes: the copies
      // contradict each other and neither can count as verified.
      this.quarantine(delivery, record, span, "segment_conflict", prior.evidence.span.from);
      return;
    }
    segment.frames.set(record.seq, entry);
    const known = holders ?? new Set<number>();
    known.add(segmentIndex);
    this.frameIndex.set(hash, known);
    if (record.type === "close" && segment.closeSeq === null) {
      segment.closeSeq = record.seq;
    }
  }

  push(bytes: Uint8Array): void {
    if (this.final) {
      throw new Error("capture already closed");
    }
    if (this.bytes + bytes.byteLength > MAX_CAPTURE_BYTES) {
      throw new Error("capture exceeds the input size limit");
    }
    this.bytes += bytes.byteLength;
    this.inputHash.update(bytes);
    this.frameReader.push(bytes);
  }

  finish(): Capture {
    if (this.final) {
      return this.final;
    }
    this.frameReader.finish();
    if (this.deliveries.length === 0) {
      this.faults.push({ code: "no_header" });
    }
    const unsealed = new Set<number>();
    for (const delivery of this.deliveries) {
      if (delivery.closeSeq !== null) {
        continue;
      }
      // A delivery without a close only breaks the segment when no other
      // delivery of the same session supplied the closing frame.
      if (delivery.segmentIndex === null || this.segments[delivery.segmentIndex].closeSeq === null) {
        if (delivery.segmentIndex !== null) {
          unsealed.add(delivery.segmentIndex);
        }
        this.faults.push({ code: "missing_close" });
      }
    }
    for (const index of unsealed) {
      this.segments[index].faulty = true;
    }
    const accepted: Entry[] = [];
    const quarantined: Entry[] = [];
    for (const segment of this.segments) {
      for (const [seq, entry] of [...segment.frames].sort((a, b) => a[0] - b[0])) {
        if (segment.conflicts.has(seq)) {
          quarantined.push(entry, ...segment.quarantined.get(seq) ?? []);
        } else {
          accepted.push(entry);
        }
      }
    }
    quarantined.sort((a, b) => a.evidence.span.from - b.evidence.span.from);
    const last = this.segments.at(-1);
    this.closeSeq = last?.closeSeq ?? null;
    this.final = {
      station: this.expectedStation,
      device: this.deliveries[0]?.open.device ?? null,
      bytes: this.bytes,
      digest: this.inputHash.digest("hex"),
      closeSeq: this.closeSeq,
      restarts: Math.max(0, this.segments.length - 1),
      segments: this.segments.map(segment => ({
        index: segment.index,
        closeSeq: segment.closeSeq,
        complete: segment.sealed,
      })),
      complete: this.faults.length === 0 && this.segments.every(segment => segment.closeSeq !== null),
      accepted,
      quarantined,
      repeats: this.repeats,
      faults: this.faults,
    };
    return this.final;
  }
}

export function captureEntries<K extends CaptureEntry["type"]>(
  capture: Capture, type: K, segment?: number,
): Entry<Extract<CaptureEntry, { type: K }>>[] {
  return capture.accepted.filter(
    (entry): entry is Entry<Extract<CaptureEntry, { type: K }>> =>
      entry.record.type === type && (segment === undefined || entry.segment === segment),
  );
}

export async function readCapture(
  path: string, station: string, plan: NightPlan, chunkSize: number,
): Promise<Capture> {
  const reader = new StationCapture(station, plan);
  for await (const chunk of createReadStream(path, { highWaterMark: chunkSize })) {
    reader.push(chunk as Buffer);
  }
  return reader.finish();
}
