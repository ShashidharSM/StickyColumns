import assert from "node:assert/strict";
import test from "node:test";
import {
  COLORS, compactRevision, draftMatchesNote, initializeBoard, LIMITS, RECOVERY_LIMITS, parseBoard, readDraft, readBoard, readPendingBoard,
  recoverBoard, saveBoard, saveBoardRevision, savePendingBoard,
} from "./board.mjs";

const legacy = { columns: [
  { id: "c1", name: "Inbox", color: "blue", notes: [{ id: "n1", text: "<b>Plain text</b>" }] },
  { id: "c2", name: "Done", color: "green", notes: [{ id: "n1", text: "" }] },
] };
const parse = board => parseBoard(JSON.stringify(board));

test("legacy boards and empty boards round-trip", () => {
  assert.deepEqual(parse(legacy), legacy);
  assert.deepEqual(parse({ columns: [] }), { columns: [] });
});

test("invalid types, colors, and duplicate IDs are rejected", () => {
  for (const change of [
    board => { board.columns[0] = null; },
    board => { board.columns[0].notes = undefined; },
    board => { board.columns[0].color = "foreign-class"; },
    board => { board.columns[0].notes[0].text = {}; },
    board => { board.columns[0].id = " "; },
    board => { board.columns[1].id = "c1"; },
    board => { board.columns[0].notes.push({ id: "n1", text: "" }); },
  ]) {
    const board = structuredClone(legacy);
    change(board);
    assert.throws(() => parse(board));
  }
});

test("board and field limits are enforced", () => {
  const column = legacy.columns[0];
  assert.throws(() => parse({ columns: Array.from({ length: 11 }, (_, i) => ({ ...column, id: String(i) })) }), /10 columns/);
  assert.throws(() => parse({ columns: [{ ...column, notes: Array.from({ length: LIMITS.notes + 1 }, (_, i) => ({ id: String(i), text: "" })) }] }), /1,000 notes/);
  assert.throws(() => parse({ columns: [{ ...column, name: "a".repeat(LIMITS.name + 1) }] }), /Invalid column/);
  assert.throws(() => parse({ columns: [{ ...column, notes: [{ id: "n", text: "a".repeat(LIMITS.text + 1) }] }] }), /Invalid note/);
  assert.throws(() => parseBoard("é".repeat(LIMITS.bytes / 2 + 1)), /2 MiB/);
});

test("unreadable saved data is returned intact and denied reads are reported", () => {
  const raw = '{"columns":[null]}';
  assert.deepEqual(readBoard(() => ({ getItem: () => raw }), "key"), { raw });
  assert.deepEqual(readBoard(() => ({ getItem: () => null }), "key"), {});
  assert.deepEqual(readBoard(() => { throw new Error("Denied"); }, "key"), { blocked: true });
});

test("failed writes are reported and a later save can succeed", () => {
  const raw = JSON.stringify(legacy);
  assert.equal(saveBoard(() => ({ setItem() { throw new Error("Quota"); } }), "key", raw), false);
  assert.equal(saveBoard(() => ({ setItem(key, value) {
    assert.equal(key, "key");
    assert.equal(value, raw);
  } }), "key", raw), true);
});

test("recovery keeps ordered, valid parts across field, count, and byte limits", () => {
  const title = "a".repeat(LIMITS.name - 1) + "💡continued";
  const longNote = "a".repeat(LIMITS.text - 1) + "💡continued";
  const noteTexts = [longNote, ...Array(80).fill("界".repeat(LIMITS.text)), ...Array(1000).fill("tail")];
  const raw = JSON.stringify({ columns: [{
    id: "legacy", name: title, color: "blue",
    notes: noteTexts.map((text, index) => ({ id: String(index), text })),
  }] });
  assert.deepEqual(readBoard(() => ({ getItem: () => raw }), "key"), { raw, overLimit: true });
  const parts = recoverBoard(raw);
  assert.ok(parts.length > 2);
  const chunks = new Map();
  for (const part of parts) {
    for (const note of parseBoard(part.raw).columns[0].notes) {
      const id = note.id.replace(/-part-\d+$/, "");
      chunks.set(id, (chunks.get(id) ?? "") + note.text);
      assert.doesNotMatch(note.text, /[\uD800-\uDFFF]/u);
    }
  }
  assert.deepEqual(Array.from(chunks.values()), [title, ...noteTexts]);
  assert.throws(() => recoverBoard('{"columns":[null]}'), /Invalid column/);
});

test("recovery packs all repaired columns into one file where possible", () => {
  const board = structuredClone(legacy);
  board.columns[0].notes[0].text = "a".repeat(LIMITS.text + 1);
  const parts = recoverBoard(JSON.stringify(board));
  assert.equal(parts.length, 1);
  const recovered = parseBoard(parts[0].raw);
  assert.deepEqual(recovered.columns.map(column => column.name), ["Inbox", "Done"]);
  assert.equal(recovered.columns[0].notes.map(note => note.text).join(""), board.columns[0].notes[0].text);
});

test("revision checks preserve another writer's board and still allow ordinary fallback saves", async () => {
  let value = "original";
  const storage = () => ({ getItem: () => value, setItem: (_, raw) => { value = raw; } });
  const save = (locks, expected, raw) => saveBoardRevision(storage, locks, "board", expected, raw);
  let pending = Promise.resolve();
  const locks = { request(_, callback) {
    pending = pending.then(callback);
    return pending;
  } };
  assert.deepEqual(await Promise.all([save(locks, "original", "first"), save(locks, "original", "second")]),
    ["saved", "conflict"]);
  assert.equal(value, "first");
  assert.equal(await save(undefined, "first", "third"), "saved");
  assert.equal(await save({ request() { throw new Error("Unavailable"); } }, "third", "fourth"), "saved");
  assert.equal(value, "fourth");
});

test("a compact pending save retains its exact revision, content, and draft acknowledgements", async () => {
  let entry = null;
  let board = JSON.stringify({ columns: [] }, null, 2) + "\n";
  const storage = () => ({
    getItem: key => key === "board" ? board : entry,
    setItem: (key, raw) => { if (key === "board") board = raw; else entry = raw; },
  });
  const raw = JSON.stringify(legacy);
  const expected = await compactRevision(board);
  const drafts = [{ key: "draft", columnId: "c1", noteId: "n1" }];
  assert.equal(savePendingBoard(storage, "pending", raw, expected, drafts), true);
  assert.deepEqual(readPendingBoard(storage, "pending"), { board: legacy, raw, expected, drafts });
  const original = board;
  board = original.trim();
  assert.equal(await saveBoardRevision(storage, undefined, "board", expected, raw), "conflict");
  board = original;
  assert.equal(await saveBoardRevision(storage, undefined, "board", expected, raw), "saved");
  assert.equal(board, raw);

  entry = JSON.stringify([original.length, "draft"]) + "\n" + original + raw;
  assert.deepEqual(readPendingBoard(storage, "pending"), { board: legacy, raw, expected: original, drafts: [{ key: "draft" }] });
  assert.equal(savePendingBoard(storage, "pending", raw, null), true);
  assert.deepEqual(readPendingBoard(storage, "pending"), { board: legacy, raw, expected: null, drafts: [] });
});

test("the shared draft reader accepts only valid stored draft text", () => {
  const drafts = { "draft:empty": "", "draft:valid": "Edited text", "draft:large": "x".repeat(LIMITS.text + 1), board: "board data" };
  const storage = () => ({ getItem: key => drafts[key] ?? null });
  assert.equal(readDraft(storage, "draft:", "draft:missing"), undefined);
  assert.equal(readDraft(storage, "draft:", "draft:large"), undefined);
  assert.equal(readDraft(storage, "draft:", "board"), undefined);
  assert.deepEqual(readDraft(storage, "draft:", "draft:empty"), { key: "draft:empty", text: "" });
  assert.deepEqual(readDraft(storage, "draft:", "draft:valid"), { key: "draft:valid", text: "Edited text" });
});

test("draft acknowledgement requires the exact column, note, and text", () => {
  const target = { columnId: "c1", noteId: "n1", text: "<b>Plain text</b>" };
  assert.equal(draftMatchesNote(legacy, target), true);
  assert.equal(draftMatchesNote(legacy, { ...target, columnId: "c2" }), false);
  assert.equal(draftMatchesNote(legacy, { ...target, noteId: "missing" }), false);
  assert.equal(draftMatchesNote(legacy, { ...target, text: "New edit" }), false);
  assert.equal(draftMatchesNote(legacy, { text: target.text }), false);
  assert.equal(draftMatchesNote(legacy, { ...target, columnId: "c2", text: "" }), true);
});

test("shared board validation accepts only string palette keys", () => {
  for (const color of COLORS) {
    const board = { columns: [{ ...legacy.columns[0], color }] };
    assert.deepEqual(parse(board), board);
  }
  for (const color of [["unknown"], ["blue", "green"], [["blue"]], { toString: "blue" }, null, 1]) {
    const raw = JSON.stringify({ columns: [{ ...legacy.columns[0], color }] });
    assert.throws(() => parseBoard(raw), /Invalid column/);
    assert.throws(() => recoverBoard(raw), /Invalid column/);
    assert.deepEqual(readBoard(() => ({ getItem: () => raw }), "board"), { raw });
  }
});

test("a stored board with an older palette value can be repaired without changing IDs or notes", () => {
  const board = structuredClone(legacy);
  board.columns[0].color = ["blue"];
  const raw = JSON.stringify(board);
  assert.throws(() => parseBoard(raw), /Invalid column color/);
  assert.deepEqual(readBoard(() => ({ getItem: () => raw }), "board"), { raw, legacyColors: true });
  const [part] = recoverBoard(raw);
  assert.equal(part.columns[0].convertedColor, "blue");
  assert.deepEqual(parseBoard(part.raw), legacy);
});

test("starter initialization rechecks storage under the lock and leaves edited tabs alone", async () => {
  let value = null;
  let writes = 0;
  const storage = () => ({
    getItem: () => value,
    setItem: (_, raw) => { value = raw; writes++; },
  });
  let queue = Promise.resolve();
  const locks = { request(_, action) { queue = queue.then(action); return queue; } };
  const raw = JSON.stringify(legacy);
  const other = '{"columns":[]}';
  const outcomes = await Promise.all([
    initializeBoard(storage, locks, "board", raw, () => true),
    initializeBoard(storage, locks, "board", other, () => true),
    initializeBoard(storage, locks, "board", other, () => false),
  ]);
  assert.deepEqual(outcomes, [{ created: true, stored: raw }, { board: legacy, stored: raw }, {}]);
  assert.equal(writes, 1);
  assert.deepEqual(await initializeBoard(storage, undefined, "board", other, () => true), { board: legacy, stored: raw });
  assert.equal(writes, 1);
});

test("legacy recovery caps column and note counts before packing", () => {
  const columns = Array.from({ length: RECOVERY_LIMITS.columns }, (_, index) => ({
    id: String(index), name: "Column " + index, color: "blue", notes: [],
  }));
  columns[0].notes = Array.from({ length: RECOVERY_LIMITS.notes }, (_, index) => ({
    id: String(index), text: "Note " + index,
  }));
  const recovered = recoverBoard(JSON.stringify({ columns })).flatMap(part => parseBoard(part.raw).columns);
  assert.equal(new Set(recovered.map(column => column.id)).size, RECOVERY_LIMITS.columns);
  assert.equal(recovered.reduce((total, column) => total + column.notes.length, 0), RECOVERY_LIMITS.notes);
  assert.throws(() => recoverBoard(JSON.stringify({ columns: [...columns, { ...columns[1], id: "extra" }] })), /100 columns/);
  columns[0].notes.push({ id: "extra", text: "Extra" });
  assert.throws(() => recoverBoard(JSON.stringify({ columns })), /10,000 notes/);
});
