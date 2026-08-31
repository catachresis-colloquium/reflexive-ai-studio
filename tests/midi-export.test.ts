import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import vm from "node:vm";

const studioPath = new URL("../studio/reflexive-ai-studio.html", import.meta.url);
const recoveredPath = new URL(
  "../archive/recovered-base/reflexive-ai-studio.html",
  import.meta.url,
);

const studioSource = readFileSync(studioPath, "utf8");
const midiBlock = studioSource.match(
  /\/\/ MIDI_EXPORT_BEGIN\s*([\s\S]*?)\s*\/\/ MIDI_EXPORT_END/,
);

if (!midiBlock) {
  throw new Error("MIDI export block is missing from the active studio");
}

const COLUMNS = [
  { id: "l-relationship" },
  { id: "l-arm" },
  { id: "l-body" },
  { id: "l-leg" },
  { id: "l-support" },
  { id: "centre" },
  { id: "r-support" },
  { id: "r-leg" },
  { id: "r-body" },
  { id: "r-arm" },
  { id: "r-relationship" },
];

const context = vm.createContext({ COLUMNS, TextEncoder, Uint8Array });
vm.runInContext(
  `${midiBlock[1]}\nglobalThis.__reflexiveMidi = ReflexiveMidi;`,
  context,
);

const midi = context.__reflexiveMidi as {
  PPQ: number;
  create: (project: unknown) => Uint8Array;
  pitchForEvent: (event: Record<string, unknown>) => number;
};

function ascii(bytes: Uint8Array, offset: number, length: number): string {
  return String.fromCharCode(...bytes.slice(offset, offset + length));
}

function u16(bytes: Uint8Array, offset: number): number {
  return (bytes[offset] << 8) | bytes[offset + 1];
}

function u32(bytes: Uint8Array, offset: number): number {
  return (
    bytes[offset] * 0x1000000 +
    (bytes[offset + 1] << 16) +
    (bytes[offset + 2] << 8) +
    bytes[offset + 3]
  );
}

function readVlq(bytes: Uint8Array, start: number): [number, number] {
  let value = 0;
  let offset = start;
  while (offset < bytes.length) {
    const byte = bytes[offset++];
    value = (value << 7) | (byte & 0x7f);
    if ((byte & 0x80) === 0) return [value, offset];
  }
  throw new Error("Truncated MIDI variable-length quantity");
}

type MidiEvent = {
  tick: number;
  status: number;
  type?: number;
  data: number[];
};

function parseTrack(bytes: Uint8Array, offset: number): {
  events: MidiEvent[];
  next: number;
} {
  expect(ascii(bytes, offset, 4)).toBe("MTrk");
  const length = u32(bytes, offset + 4);
  const end = offset + 8 + length;
  const events: MidiEvent[] = [];
  let cursor = offset + 8;
  let tick = 0;

  while (cursor < end) {
    const [delta, afterDelta] = readVlq(bytes, cursor);
    tick += delta;
    cursor = afterDelta;
    const status = bytes[cursor++];

    if (status === 0xff) {
      const type = bytes[cursor++];
      const [metaLength, afterLength] = readVlq(bytes, cursor);
      cursor = afterLength;
      const data = [...bytes.slice(cursor, cursor + metaLength)];
      cursor += metaLength;
      events.push({ tick, status, type, data });
      continue;
    }

    const dataLength = (status & 0xf0) === 0xc0 ? 1 : 2;
    const data = [...bytes.slice(cursor, cursor + dataLength)];
    cursor += dataLength;
    events.push({ tick, status, data });
  }

  return { events, next: end };
}

const project = {
  metadata: { title: "Test movement", creator: "Studio test" },
  score: { tempo: 96, meter: { numerator: 4, denominator: 4 } },
  performers: [{ id: "performer-a", name: "Performer A" }],
  events: [
    {
      id: "move-a",
      performerId: "performer-a",
      kind: "direction",
      label: "Forward high",
      start: 0,
      duration: 1,
      column: "r-support",
      direction: "forward",
      level: "high",
      effort: { weight: "neutral" },
    },
    {
      id: "note-a",
      performerId: "performer-a",
      kind: "annotation",
      label: "Phrase boundary",
      start: 1,
      duration: 0.125,
      column: "centre",
    },
  ],
};

describe("Reflexive MIDI export", () => {
  test("preserves the recovered artifact and evolves a separate active edition", () => {
    const recovered = readFileSync(recoveredPath);
    const active = readFileSync(studioPath);
    expect(createHash("sha256").update(recovered).digest("hex")).toBe(
      "66aaa0aaba45d38b018e2be06546fd7cd23b4816c52901e791abdef58bba5949",
    );
    expect(active.equals(recovered)).toBe(false);
  });

  test("writes a format-1 MIDI file with conductor and performer tracks", () => {
    const bytes = midi.create(project);
    expect(ascii(bytes, 0, 4)).toBe("MThd");
    expect(u32(bytes, 4)).toBe(6);
    expect(u16(bytes, 8)).toBe(1);
    expect(u16(bytes, 10)).toBe(2);
    expect(u16(bytes, 12)).toBe(480);

    const conductor = parseTrack(bytes, 14);
    const performer = parseTrack(bytes, conductor.next);
    const tempo = conductor.events.find((event) => event.type === 0x51);
    const meter = conductor.events.find((event) => event.type === 0x58);
    const noteOn = performer.events.find(
      (event) => (event.status & 0xf0) === 0x90,
    );
    const noteOff = performer.events.find(
      (event) => (event.status & 0xf0) === 0x80,
    );
    const marker = performer.events.find((event) => event.type === 0x06);

    expect(tempo?.data).toEqual([0x09, 0x89, 0x68]); // 625,000 µs/qn
    expect(meter?.data).toEqual([4, 2, 24, 8]);
    expect(noteOn).toMatchObject({ tick: 0, data: [76, 104] });
    expect(noteOff).toMatchObject({ tick: 480, data: [76, 0] });
    expect(marker?.tick).toBe(480);
    expect(performer.next).toBe(bytes.length);
  });

  test("uses the centre column for unknown imported column identifiers", () => {
    expect(
      midi.pitchForEvent({ kind: "direction", column: "unknown", level: "middle" }),
    ).toBe(60);
  });

  test("rejects malformed scores", () => {
    expect(() => midi.create({ score: {} })).toThrow(
      "Cannot export an invalid movement score.",
    );
  });
});
