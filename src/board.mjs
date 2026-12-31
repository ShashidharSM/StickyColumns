export const MAX_COLS = 10;
export const LIMITS = Object.freeze({
  bytes: 2 * 1024 * 1024,
  notes: 1000,
  id: 128,
  name: 256,
  text: 10000,
});
export const PALETTE = Object.freeze({
  yellow: ["#FEF3C7", "#FDE68A"],
  pink: ["#FCE7F3", "#FBCFE8"],
  green: ["#DCFCE7", "#BBF7D0"],
  blue: ["#DBEAFE", "#BFDBFE"],
  purple: ["#EDE9FE", "#DDD6FE"],
});
export const COLORS = Object.keys(PALETTE);
const encoder = new TextEncoder();
export const RECOVERY_BYTES = 16 * 1024 * 1024;
export const RECOVERY_LIMITS = Object.freeze({ columns: 100, notes: 10000 });

export class BoardLimitError extends Error {}
class LegacyColorError extends Error {}

export function withinByteLimit(text) {
  return text.length <= LIMITS.bytes && encoder.encode(text).length <= LIMITS.bytes;
}

function isRecord(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function addId(ids, id) {
  if (typeof id !== "string" || !id.trim() || ids.has(id)) return false;
  ids.add(id);
  return true;
}

export function parseBoard(raw) {
  if (!withinByteLimit(raw)) throw new BoardLimitError("Board exceeds the 2 MiB limit.");
  return parseShape(raw, LIMITS, MAX_COLS);
}

function parseShape(raw, limits, maxColumns, operation = "A board", convertedColors) {
  const board = JSON.parse(raw);
  if (!Array.isArray(board?.columns)) {
    throw new Error("A board must contain at most 10 columns.");
  }
  if (board.columns.length > maxColumns) {
    throw new BoardLimitError(`${operation} may contain at most ${maxColumns} columns.`);
  }
  let noteCount = 0;
  for (const column of board.columns) {
    if (Array.isArray(column?.notes)) noteCount += column.notes.length;
    if (noteCount > limits.notes) {
      const formatted = limits.notes.toLocaleString("en-US");
      throw new BoardLimitError(`${operation} may contain at most ${formatted} notes.`);
    }
  }

  const columnIds = new Set();
  const columns = board.columns.map((column, index) => {
    if (!isRecord(column) || !addId(columnIds, column.id) ||
        typeof column.name !== "string" ||
        !Array.isArray(column.notes)) {
      throw new Error("Invalid column or duplicate column ID.");
    }
    let color = column.color;
    if (Array.isArray(color) && color.length === 1 && typeof color[0] === "string" && Object.hasOwn(PALETTE, color[0])) {
      if (!convertedColors) throw new LegacyColorError("Invalid column color. A stored legacy board can be recovered explicitly.");
      [color] = color;
      convertedColors.add(index);
    }
    if (typeof color !== "string" || !Object.hasOwn(PALETTE, color)) throw new Error("Invalid column color.");
    if (column.id.length > limits.id || column.name.length > limits.name) {
      throw new BoardLimitError("Invalid column length.");
    }
    const noteIds = new Set();
    const notes = column.notes.map(note => {
      if (!isRecord(note) || !addId(noteIds, note.id) || typeof note.text !== "string") {
        throw new Error("Invalid note or duplicate note ID within a column.");
      }
      if (note.id.length > limits.id || note.text.length > limits.text) {
        throw new BoardLimitError("Invalid note length.");
      }
      return { id: note.id, text: note.text };
    });
    return { id: column.id, name: column.name, color, notes };
  });
  return { columns };
}

function* textParts(text, length) {
  let start = 0;
  do {
    let end = Math.min(start + length, text.length);
    if (end < text.length && text.codePointAt(end - 1) > 0xffff) end--;
    yield text.slice(start, end);
    start = end;
  } while (start < text.length);
}

export function recoverBoard(raw) {
  if (raw.length > RECOVERY_BYTES || encoder.encode(raw).length > RECOVERY_BYTES) {
    throw new BoardLimitError("Recovery preview is limited to 16 MiB.");
  }
  const recovery = { id: Infinity, name: Infinity, text: Infinity, notes: RECOVERY_LIMITS.notes };
  const convertedColors = new Set();
  const board = parseShape(raw, recovery, RECOVERY_LIMITS.columns, "A recovery preview", convertedColors);
  if (convertedColors.size) {
    const normalized = JSON.stringify(board);
    // A color-only repair can preserve all IDs and return the board as one part.
    if (board.columns.length <= MAX_COLS && withinByteLimit(normalized)) {
      try {
        parseBoard(normalized);
        return [{
          columns: board.columns.map(({ name, color }, index) => ({
            name, column: index + 1, convertedColor: convertedColors.has(index) ? color : undefined,
          })),
          raw: normalized,
        }];
      } catch (error) {
        if (!(error instanceof BoardLimitError)) throw error;
      }
    }
  }
  const parts = [];
  const segments = [];
  const usedIds = new Set(board.columns.filter(column => column.id.length <= LIMITS.id).map(column => column.id));
  const shellBytes = encoder.encode('{"columns":[]}').length;
  let batch = [];
  let batchBytes = shellBytes;
  let batchNotes = 0;
  function finishBatch() {
    parts.push({
      columns: batch.map(({ data, name, column, shortenedTitle, splitNotes }) => ({
        name, column, shortenedTitle, splitNotes,
        convertedColor: convertedColors.has(column - 1) ? data.color : undefined,
      })),
      raw: JSON.stringify({ columns: batch.map(segment => segment.data) }),
    });
    batch = [];
    batchBytes = shellBytes;
    batchNotes = 0;
  }
  board.columns.forEach((original, index) => {
    const [name] = textParts(original.name, LIMITS.name);
    let id = original.id;
    if (id.length > LIMITS.id) {
      let suffix = 0;
      do {
        id = `recovered-column-${index + 1}-${++suffix}`;
      } while (usedIds.has(id));
      usedIds.add(id);
    }
    const column = { id, color: original.color, name, notes: [] };
    const baseBytes = encoder.encode(JSON.stringify({ columns: [column] })).length;
    let bytes = baseBytes;
    const splitNotes = original.notes.filter(note => note.text.length > LIMITS.text).length;
    const shortenedTitle = name !== original.name;

    function finishPart() {
      segments.push({ column: index + 1, name, shortenedTitle, splitNotes,
        data: { ...column }, bytes: bytes - shellBytes });
      column.notes = [];
      bytes = baseBytes;
    }

    function appendText(text, id) {
      let segment = 0;
      for (const chunk of textParts(text, LIMITS.text)) {
        const note = { id: `${id}-part-${++segment}`, text: chunk };
        const size = encoder.encode(JSON.stringify(note)).length;
        if (column.notes.length === LIMITS.notes || bytes + size + 1 > LIMITS.bytes) finishPart();
        bytes += size + Number(column.notes.length > 0);
        column.notes.push(note);
      }
    }

    if (shortenedTitle) appendText(original.name, "title");
    original.notes.forEach((note, index) => appendText(note.text, `note-${index + 1}`));
    finishPart();
  });
  for (const segment of segments) {
    if (batch.length === MAX_COLS || batchNotes + segment.data.notes.length > LIMITS.notes ||
        batchBytes + segment.bytes + Number(batch.length > 0) > LIMITS.bytes ||
        batch.some(item => item.data.id === segment.data.id)) finishBatch();
    batchBytes += segment.bytes + Number(batch.length > 0);
    batchNotes += segment.data.notes.length;
    batch.push(segment);
  }
  if (batch.length || !parts.length) finishBatch();
  return parts;
}

export function readBoard(storage, key) {
  let raw;
  try {
    raw = storage().getItem(key);
  } catch {
    return { blocked: true };
  }
  if (raw === null) return {};
  try {
    return { board: parseBoard(raw), stored: raw };
  } catch (error) {
    if (error instanceof LegacyColorError) return { raw, legacyColors: true };
    return error instanceof BoardLimitError ? { raw, overLimit: true } : { raw };
  }
}

export function saveBoard(storage, key, raw) {
  try {
    storage().setItem(key, raw);
    return true;
  } catch {
    return false;
  }
}

export async function compactRevision(raw) {
  if (raw === null || !globalThis.crypto?.subtle) return raw;
  try {
    // UTF-16 preserves exact storage values, including legacy lone surrogates.
    const bytes = new DataView(new ArrayBuffer(raw.length * 2));
    for (let index = 0; index < raw.length; index++) bytes.setUint16(index * 2, raw.charCodeAt(index));
    const digest = await globalThis.crypto.subtle.digest("SHA-256", bytes);
    return { digest: Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, "0")).join("") };
  } catch {
    return raw;
  }
}

async function withBoardLock(locks, key, action) {
  if (locks?.request) {
    try {
      return await locks.request(key, action);
    } catch {
      // Some file origins expose the API but deny access to a lock.
    }
  }
  return action();
}

export function initializeBoard(storage, locks, key, raw, untouched) {
  return withBoardLock(locks, key, () => {
    if (!untouched()) return {};
    const saved = readBoard(storage, key);
    if (saved.board || saved.raw !== undefined || saved.blocked) return saved;
    return saveBoard(storage, key, raw) ? { created: true, stored: raw } : { failed: true };
  });
}

export function saveBoardRevision(storage, locks, key, expected, raw) {
  async function compareAndSave() {
    try {
      const stored = storage().getItem(key);
      if (stored !== raw) {
        if (expected && typeof expected === "object") {
          const revision = await compactRevision(stored);
          if (revision?.digest !== expected.digest || storage().getItem(key) !== stored) return "conflict";
        } else if (stored !== expected) return "conflict";
      }
      return stored === raw || saveBoard(storage, key, raw) ? "saved" : "failed";
    } catch {
      return "failed";
    }
  }
  return withBoardLock(locks, key, compareAndSave);
}

export function readDraft(storage, prefix, key) {
  if (typeof key !== "string" || !key.startsWith(prefix)) return undefined;
  try {
    const text = storage().getItem(key);
    if (typeof text === "string" && text.length <= LIMITS.text) return { key, text };
  } catch {}
}

export function draftMatchesNote(board, { columnId, noteId, text }) {
  if (typeof columnId !== "string" || typeof noteId !== "string") return false;
  const column = board.columns.find(item => item.id === columnId);
  const note = column?.notes.find(item => item.id === noteId);
  return note !== undefined && note.text === text;
}

export function readPendingBoard(storage, key) {
  try {
    const entry = storage().getItem(key);
    if (entry === null) return null;
    const headerEnd = entry.indexOf("\n");
    const header = JSON.parse(entry.slice(0, headerEnd));
    if (Array.isArray(header)) {
      const [baseLength, draftKey] = header;
      if (!Number.isSafeInteger(baseLength) || baseLength < -1 || baseLength >= entry.length ||
          (draftKey !== null && typeof draftKey !== "string")) return null;
      const rawStart = headerEnd + 1 + Math.max(0, baseLength);
      const raw = entry.slice(rawStart);
      const expected = baseLength < 0 ? null : entry.slice(headerEnd + 1, rawStart);
      return { board: parseBoard(raw), raw, expected, drafts: draftKey === null ? [] : [{ key: draftKey }] };
    }
    const { expected, drafts, version } = header;
    if (version !== 2 || !Array.isArray(drafts) ||
        !drafts.every(draft => typeof draft?.key === "string" &&
          ((draft.columnId === undefined && draft.noteId === undefined) ||
           (typeof draft.columnId === "string" && typeof draft.noteId === "string"))) ||
        !(expected === null || typeof expected === "string" || /^[a-f0-9]{64}$/.test(expected?.digest ?? ""))) return null;
    const raw = entry.slice(headerEnd + 1);
    return { board: parseBoard(raw), raw, expected, drafts };
  } catch {
    return null;
  }
}

export function savePendingBoard(storage, key, raw, expected, drafts = []) {
  return saveBoard(storage, key, JSON.stringify({ version: 2, expected, drafts }) + "\n" + raw);
}
