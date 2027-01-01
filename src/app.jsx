import React, { useEffect, useId, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import {
  BoardLimitError, COLORS, PALETTE, MAX_COLS, LIMITS, RECOVERY_BYTES, parseBoard, readBoard, readPendingBoard,
  compactRevision, draftMatchesNote, initializeBoard, readDraft, recoverBoard, saveBoard, saveBoardRevision, savePendingBoard, withinByteLimit,
} from "./board.mjs";

// ===== Footer config: set your website URL/text here =====
const WEBSITE_URL = "https://imshashi.com"; // <-- change to your site
const WEBSITE_TEXT = "imshashi.com"; // <-- link label
const STORAGE_KEY = "sticky-columns:v1";
const DRAFT_PREFIX = STORAGE_KEY + ":draft:";
const PENDING_KEY = STORAGE_KEY + ":pending";
const PENDING_PREFIX = PENDING_KEY + ":";
const RECOVERY_PAGE_SIZE = 5;
const OWNER_PREFIX = STORAGE_KEY + ":writer:";
const OWNER_TIMEOUT = 5 * 60 * 1000;
const THEME_KEY = "sticky-columns:theme";

function uid(){ return Math.random().toString(36).slice(2,10) + Date.now().toString(36).slice(-4); }
function uniqueId() { return globalThis.crypto?.randomUUID?.() ?? uid(); }
function randomColor(){ return COLORS[Math.floor(Math.random() * COLORS.length)]; }

function removeStored(storage, key) {
  try {
    storage().removeItem(key);
    return true;
  } catch {
    return false;
  }
}

function listKeys(prefix) {
  try { return Object.keys(localStorage).filter(key => key.startsWith(prefix)); } catch { return []; }
}

function ownerOf(key, prefix) {
  return key.slice(prefix.length).split(":")[0];
}

function isPendingKey(key) {
  return typeof key === "string" && key.startsWith(PENDING_PREFIX) &&
    /^[a-zA-Z0-9_-]{1,128}$/.test(key.slice(PENDING_PREFIX.length));
}

function ownerActive(owner) {
  try { return parseInt(localStorage.getItem(OWNER_PREFIX + owner), 10) > Date.now(); } catch { return false; }
}

async function withInactiveOwner(owner, action) {
  const key = OWNER_PREFIX + owner;
  async function claim(locked = false) {
    const token = uniqueId();
    const ownsClaim = () => {
      try { return localStorage.getItem(key)?.endsWith(":" + token); } catch { return false; }
    };
    function renew() {
      return saveBoard(() => localStorage, key, `${Date.now() + OWNER_TIMEOUT}:${token}`);
    }
    renew();
    if (!locked && !ownsClaim()) return "unavailable";
    const heartbeat = setInterval(() => { if (ownsClaim()) renew(); }, 15000);
    try {
      await action();
      return "claimed";
    }
    finally {
      clearInterval(heartbeat);
      if (ownsClaim()) removeStored(() => localStorage, key);
    }
  }
  if (navigator.locks?.request) {
    let entered = false;
    try {
      return await navigator.locks.request(key, { ifAvailable: true }, lock => {
        entered = true;
        return lock ? claim(true) : "busy";
      });
    } catch {
      if (entered) return "unavailable";
    }
  }
  return ownerActive(owner) ? "busy" : claim();
}

const draftFromStorage = key => readDraft(() => localStorage, DRAFT_PREFIX, key);

function readDrafts(isActive) {
  const drafts = {};
  for (const key of listKeys(DRAFT_PREFIX)) {
    if (isActive(ownerOf(key, DRAFT_PREFIX))) continue;
    const draft = draftFromStorage(key);
    if (draft) drafts[key] = draft.text;
  }
  return drafts;
}

function snapshotDrafts(snapshot) {
  return snapshot.drafts.flatMap(({ key, columnId, noteId }) => {
    const draft = draftFromStorage(key);
    if (!draft) return [];
    const acknowledgement = { ...draft, columnId, noteId };
    return draftMatchesNote(snapshot.board, acknowledgement) ? [acknowledgement] : [];
  });
}

function App({ initial, initialRevision }){
  const [writer] = useState(uniqueId);
  const writerKey = OWNER_PREFIX + writer;
  const journalKey = PENDING_PREFIX + writer;
  const [pendingKey] = useState(() => {
    try {
      const key = sessionStorage.getItem(PENDING_KEY);
      if (isPendingKey(key)) return key;
    } catch {}
    return null;
  });
  const [data, setBoard] = useState(() => initial.board ?? (initial.raw !== undefined
    ? { columns: [] }
    : { columns: [
        { id: uid(), name: "To Do", color: "yellow", notes: [
          { id: uid(), text: "Click a note to edit" },
          { id: uid(), text: "Drag me to another column" },
        ] },
        { id: uid(), name: "Doing", color: "pink", notes: [] },
        { id: uid(), name: "Done", color: "green", notes: [] },
      ] }));
  const current = useRef(data);
  const hasUncommittedEdit = useRef(false);
  const [protectedStorage, protectStorage] = useState(initial.raw !== undefined || initial.blocked);
  const [storageRecovery, setStorageRecovery] = useState(initial);
  const [saveStatus, setSaveStatus] = useState(null);
  const stored = useRef(initialRevision);
  const saveQueue = useRef(Promise.resolve());
  const pendingSave = useRef(null);
  const draftAcks = useRef(new Map());
  const pendingImport = useRef(0);
  const [boardGeneration, setBoardGeneration] = useState(0);
  const [recoveredDrafts, setRecoveredDrafts] = useState({});
  const [storageVersion, refreshStorage] = useState(0);
  const [availableDrafts, setAvailableDrafts] = useState({});
  const visibleDrafts = { ...availableDrafts, ...recoveredDrafts };
  const [pendingKeys, setPendingKeys] = useState([]);
  useEffect(() => {
    let obsolete = false;
    async function inspectRecovery() {
      let active = ownerActive;
      try {
        const locks = await navigator.locks?.query();
        if (locks) {
          const names = new Set([...locks.held, ...locks.pending].map(lock => lock.name));
          active = owner => owner === writer || names.has(OWNER_PREFIX + owner);
        }
      } catch {}
      if (obsolete) return;
      setAvailableDrafts(readDrafts(active));
      setPendingKeys(listKeys(PENDING_PREFIX)
        .filter(key => isPendingKey(key) && key !== journalKey && key !== pendingSave.current?.source &&
          !active(ownerOf(key, PENDING_PREFIX))));
    }
    void inspectRecovery();
    return () => { obsolete = true; };
  }, [storageVersion]);
  const [journalFailed, setJournalFailed] = useState(false);
  const [recoveryNotice, setRecoveryNotice] = useState(null);
  const [draftWriteErrors, setDraftWriteErrors] = useState(() => new Set());
  const [recoveryFile, setRecoveryFile] = useState(null);
  const [recovery, setRecovery] = useState(null);
  const [recoveryPage, setRecoveryPage] = useState(0);

  function reportDraftWrite(key, failed) {
    setDraftWriteErrors(errors => {
      if (errors.has(key) === failed) return errors;
      const next = new Set(errors);
      if (failed) next.add(key);
      else next.delete(key);
      return next;
    });
  }

  function forgetDraft(key) {
    try {
      localStorage.removeItem(key);
    } catch {
      return;
    }
    setAvailableDrafts(drafts => Object.fromEntries(Object.entries(drafts).filter(([id]) => id !== key)));
    refreshStorage(version => version + 1);
    reportDraftWrite(key, false);
    setRecoveredDrafts(drafts => {
      const remaining = { ...drafts };
      delete remaining[key];
      return remaining;
    });
  }

  function exposeDraft(draft) {
    setRecoveredDrafts(drafts => ({ ...drafts, [draft.key]: draft.text }));
  }

  function writeJournal(entry) {
    if (entry.source) return;
    const drafts = entry.drafts.filter(({ key, text }) => draftFromStorage(key)?.text === text)
      .map(({ key, columnId, noteId }) => ({ key, columnId, noteId }));
    const saved = savePendingBoard(() => localStorage, journalKey, entry.raw, stored.current, drafts);
    setJournalFailed(!saved);
  }

  function persist(raw, draft, source, drafts = [...draftAcks.current.values()]) {
    if (source) stored.current = source.expected;
    const entry = { raw, draft, source: source?.key, drafts };
    pendingSave.current = entry;
    writeJournal(entry);
    const revision = compactRevision(raw);
    saveQueue.current = saveQueue.current.then(async () => {
      const nextRevision = await revision;
      const status = await saveBoardRevision(() => localStorage, navigator.locks, STORAGE_KEY, stored.current, raw);
      if (status === "saved") {
        stored.current = nextRevision;
        for (const accepted of entry.drafts) {
          const savedDraft = draftFromStorage(accepted.key);
          if (savedDraft?.text === accepted.text || (entry.draft?.key === accepted.key && !savedDraft)) {
            forgetDraft(accepted.key);
          }
          if (draftAcks.current.get(accepted.key)?.text === accepted.text) draftAcks.current.delete(accepted.key);
        }
        if (source) removeStored(() => localStorage, source.key);
        if (pendingSave.current === entry) {
          removeStored(() => localStorage, journalKey);
          setJournalFailed(false);
        } else {
          writeJournal(pendingSave.current);
        }
      } else if (draft) {
        exposeDraft(draft);
      }
      if (pendingSave.current === entry) {
        pendingSave.current = null;
        removeStored(() => sessionStorage, PENDING_KEY);
      }
      refreshStorage(version => version + 1);
      setSaveStatus(status);
    });
    return saveQueue.current;
  }

  function setData(update, { replace = false, draft, source, move } = {}) {
    const next = typeof update === "function" ? update(current.current) : update;
    if (next === current.current) return false;
    const raw = JSON.stringify(next);
    if (!withinByteLimit(raw)) {
      if (draft) exposeDraft(draft);
      alert("Board exceeds the 2 MiB limit. Shorten notes before adding more.");
      return false;
    }
    const recovered = source && snapshotDrafts(source);
    if (replace) {
      draftAcks.current.clear();
      if (recovered) {
        for (const accepted of recovered) {
          draftAcks.current.set(accepted.key, accepted);
        }
      }
    }
    if (draft) draftAcks.current.set(draft.key, draft);
    for (const [key, accepted] of draftAcks.current) {
      if (move && accepted.columnId === move.from && accepted.noteId === move.id) {
        draftAcks.current.set(key, { ...accepted, columnId: move.to, noteId: move.nextId });
      }
      const target = draftAcks.current.get(key);
      if (!draftMatchesNote(next, target)) draftAcks.current.delete(key);
    }
    current.current = next;
    setBoard(next);
    if (!protectedStorage || replace) persist(raw, draft, source, recovered);
    else if (draft) exposeDraft(draft);
    return true;
  }

  useEffect(() => {
    let releaseLock;
    let lockStopped = false;
    function renewOwner() {
      saveBoard(() => localStorage, writerKey, String(Date.now() + OWNER_TIMEOUT));
      refreshStorage(version => version + 1);
    }
    function startOwner() {
      renewOwner();
      lockStopped = false;
      if (navigator.locks?.request) void navigator.locks.request(writerKey, () => {
        if (lockStopped) return;
        return new Promise(resolve => { releaseLock = resolve; });
      }).catch(() => {});
    }
    function stopOwner() {
      const entry = pendingSave.current;
      if (entry) {
        const key = entry.source ?? journalKey;
        if (key) saveBoard(() => sessionStorage, PENDING_KEY, key);
      }
      lockStopped = true;
      releaseLock?.();
      removeStored(() => localStorage, writerKey);
    }
    function storageChanged(event) {
      if (event.key?.startsWith(OWNER_PREFIX) || event.key?.startsWith(DRAFT_PREFIX) ||
          event.key?.startsWith(PENDING_PREFIX)) refreshStorage(version => version + 1);
    }
    startOwner();
    function saveFirstBoard() {
      const untouched = () => !lockStopped && current.current === data;
      if (initial.board || protectedStorage || !untouched()) return;
      const started = initializeBoard(() => localStorage, navigator.locks, STORAGE_KEY, JSON.stringify(data), untouched);
      saveQueue.current = started.then(async result => {
        if (result.created) {
          stored.current = result.stored;
          if (pendingSave.current) writeJournal(pendingSave.current);
          stored.current = await compactRevision(result.stored);
          return;
        }
        if (!untouched()) return;
        if (result.failed) {
          setSaveStatus("failed");
          return;
        }
        if (hasUncommittedEdit.current) return;
        if (!result.board && result.raw === undefined && !result.blocked) return;
        const revision = await compactRevision(result.stored ?? result.raw ?? null);
        if (!untouched() || hasUncommittedEdit.current) return;
        stored.current = revision;
        if (result.board) {
          current.current = result.board;
          setBoard(result.board);
        } else {
          setStorageRecovery(result);
          protectStorage(true);
          if (result.raw !== undefined) {
            const empty = { columns: [] };
            current.current = empty;
            setBoard(empty);
          }
        }
      });
    }
    if (pendingKey) {
      void recoverPending(pendingKey, "resume", true).then(opened => { if (!opened) saveFirstBoard(); });
    } else saveFirstBoard();
    const heartbeat = setInterval(renewOwner, 15000);
    function resume(event) { if (event.persisted) startOwner(); }
    window.addEventListener("pageshow", resume);
    window.addEventListener("pagehide", stopOwner);
    window.addEventListener("storage", storageChanged);
    return () => {
      clearInterval(heartbeat);
      stopOwner();
      window.removeEventListener("pageshow", resume);
      window.removeEventListener("pagehide", stopOwner);
      window.removeEventListener("storage", storageChanged);
    };
  }, []);

  function markDraftEdited() {
    hasUncommittedEdit.current = true;
  }

  function saveDraft(key, text) {
    markDraftEdited();
    const saved = saveBoard(() => localStorage, key, text);
    reportDraftWrite(key, !saved);
    if (!saved) exposeDraft({ key, text });
  }

  const [columnLimit, setColumnLimit] = useState(1);
  useEffect(() => {
    const root = document.getElementById("app-root");
    const observer = new ResizeObserver(([entry]) => {
      const style = getComputedStyle(root);
      const width = Number.parseFloat(style.getPropertyValue("--column-width"));
      const gap = Number.parseFloat(style.getPropertyValue("--column-gap"));
      const fits = Math.floor((entry.contentRect.width + gap) / (width + gap));
      setColumnLimit(Math.max(1, Math.min(MAX_COLS, fits)));
    });
    observer.observe(root);
    return () => observer.disconnect();
  }, []);

  // column ops
  const addColumn = ()=> setData(d=> {
    if (d.columns.length >= columnLimit) return d;
    return ({...d, columns:[...d.columns, {id:uid(), name:`Column ${d.columns.length+1}`, color:randomColor(), notes:[]}]});
  });
  const setColumnName = (id,name)=> setData(d=> ({...d, columns:d.columns.map(c=> c.id===id? {...c, name} : c)}));
  const setColumnColor = (id,color)=> setData(d=> ({...d, columns:d.columns.map(c=> c.id===id? {...c, color} : c)}));
  function deleteColumn(column) {
    if (column.notes.length && !confirm(`Delete "${column.name}" and its ${column.notes.length} note(s)?`)) return;
    if (setData(board => ({ ...board, columns: board.columns.filter(item => item.id !== column.id) }))) {
      requestAnimationFrame(() => (document.querySelector(".col-rename") ??
        document.querySelector(".empty button"))?.focus());
    }
  }

  // note ops
  const addNote = (colId, text = "", draft) => setData(d => {
    const count = d.columns.reduce((total, column) => total + column.notes.length, 0);
    if (count >= LIMITS.notes) {
      alert("Maximum of 1,000 notes.");
      return d;
    }
    return { ...d, columns: d.columns.map(column => column.id === colId
      ? { ...column, notes: [...column.notes, { id: draft?.key ?? uid(), text }] }
      : column) };
  }, { draft: draft && { ...draft, columnId: colId, noteId: draft.key } });
  const updateNote = (colId,noteId,text,draft)=> setData(d=> ({...d, columns:d.columns.map(c=> c.id===colId? {...c, notes:c.notes.map(n=> n.id===noteId? {...n, text}:n)}:c)}), { draft: draft && { ...draft, columnId: colId, noteId } });
  const deleteNote = (colId,noteId)=> setData(d=> ({...d, columns:d.columns.map(c=> c.id===colId? {...c, notes:c.notes.filter(n=> n.id!==noteId)}:c)}));

  // note drag & drop
  const noteDragInfo = useRef(null);
  const onNoteDragStart = (colId, noteId) => (e)=>{ noteDragInfo.current = { fromColId:colId, noteId }; e.dataTransfer.effectAllowed = "move"; e.dataTransfer.setData('text/plain', 'note'); };
  const allowNoteDrop = (e)=> e.preventDefault();
  function moveNote(fromId, noteId, toId) {
    const board = current.current;
    const from = board.columns.find(column => column.id === fromId);
    const target = board.columns.find(column => column.id === toId);
    const note = from?.notes.find(item => item.id === noteId);
    if (fromId === toId || !note || !target) return false;
    let id = note.id;
    while (target.notes.some(item => item.id === id)) id = uid();
    return setData({ ...board, columns: board.columns.map(column => {
      if (column === from) return { ...column, notes: column.notes.filter(item => item !== note) };
      if (column === target) return { ...column, notes: [...column.notes, { ...note, id }] };
      return column;
    }) }, { move: { from: fromId, to: toId, id: noteId, nextId: id } });
  }

  const onDropNoteToColumn = toId => event => {
    event.preventDefault();
    const info = noteDragInfo.current;
    noteDragInfo.current = null;
    if (info) moveNote(info.fromColId, info.noteId, toId);
  };

  // column drag & drop (reorder)
  const colDragInfo = useRef(null);
  const onColDragStart = (fromIndex)=> (e)=>{ colDragInfo.current = { fromIndex }; e.dataTransfer.effectAllowed='move'; e.dataTransfer.setData('text/column', String(fromIndex)); };
  const onColDragOver = (overIndex)=> (e)=>{ if(Array.from(e.dataTransfer.types).includes('text/column')){ e.preventDefault(); e.dataTransfer.dropEffect='move'; } };
  function reorderColumn(from, to) {
    return setData(board => {
      if (from === to || !board.columns[from] || !board.columns[to]) return board;
      const columns = [...board.columns];
      const [moved] = columns.splice(from, 1);
      columns.splice(to, 0, moved);
      return { ...board, columns };
    });
  }

  const onColDrop = to => event => {
    if (!Array.from(event.dataTransfer.types).includes("text/column")) return;
    event.preventDefault();
    const info = colDragInfo.current;
    colDragInfo.current = null;
    if (info) reorderColumn(info.fromIndex, to);
  };

  // top bar buttons wiring + disable add when max
  useEffect(()=>{
    const add = ()=> addColumn();
    const exp = ()=> exportJson();
    const clr = ()=> resetAll();
    const impEl = document.getElementById('importInput');
    const importBtn = document.getElementById("importBtn");
    importBtn.onclick = () => impEl.click();
    const reorderBtn = document.getElementById("reorderBtn");
    reorderBtn.onclick = () => document.getElementById("reorderDialog").showModal();
    reorderBtn.disabled = data.columns.length < 2;
    const addBtn = document.getElementById('addColBtn');
    const themeBtn = document.getElementById('themeBtn');

    document.getElementById('addColBtn').onclick = add;
    document.getElementById('exportBtn').onclick = exp;
    document.getElementById('clearBtn').onclick = clr;
    themeBtn.onclick = ()=> toggleTheme();
    impEl.onchange = (e)=> { const f = e.target.files?.[0]; if(f) importJson(f); e.target.value=""; };
    // disable if at max
    addBtn.disabled = data.columns.length >= columnLimit;
    const limitStatus = document.getElementById("column-limit");
    limitStatus.hidden = !addBtn.disabled;
    limitStatus.textContent = addBtn.disabled
      ? `Column limit for this view: ${columnLimit}.`
      : "";
    return ()=>{ document.getElementById('addColBtn').onclick = null; document.getElementById('exportBtn').onclick=null; document.getElementById('clearBtn').onclick=null; themeBtn.onclick = null; impEl.onchange=null; importBtn.onclick=null; reorderBtn.onclick=null; };
  },[data, columnLimit]);

  function resetAll() {
    if (confirm("Clear the board? This cannot be undone.") && setData({ columns: [] })) {
      setBoardGeneration(value => value + 1);
    }
  }

  function download(raw, name) {
    const url = URL.createObjectURL(new Blob([raw], { type: "application/json" }));
    const link = document.createElement("a");
    link.href = url;
    link.download = name;
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  function exportJson() {
    download(JSON.stringify(current.current), "sticky-columns.json");
  }

  async function importJson(file) {
    const request = ++pendingImport.current;
    const boardAtSelection = current.current;
    setRecoveryFile(null);
    setRecovery(null);
    try {
      if (file.size > LIMITS.bytes) throw new BoardLimitError("Board exceeds the 2 MiB limit.");
      const imported = parseBoard(await file.text());
      if (request !== pendingImport.current) return;
      if (boardAtSelection !== current.current) {
        alert("The board changed while reading the file. Select the file again.");
        return;
      }
      if (confirm("Replace the current board with this file? Export the current board first if you need a copy.")) {
        if (setData(imported, { replace: true })) {
          setBoardGeneration(value => value + 1);
          protectStorage(false);
        }
      }
    } catch (error) {
      if (request !== pendingImport.current) return;
      if (error instanceof BoardLimitError) setRecoveryFile(file);
      alert("Import failed. " + error.message);
    }
  }

  async function previewRecovery() {
    const request = pendingImport.current;
    try {
      if (recoveryFile?.size > RECOVERY_BYTES) throw new BoardLimitError("Recovery preview is limited to 16 MiB.");
      const raw = recoveryFile ? await recoveryFile.text() : storageRecovery.raw;
      if (request === pendingImport.current) {
        setRecovery(recoverBoard(raw));
        setRecoveryPage(0);
      }
    } catch (error) {
      if (request === pendingImport.current) alert("Recovery preview failed. " + error.message);
    }
  }

  function restoreDraft(column, key, text) {
    if (pendingSave.current?.draft?.key === key) return;
    const draft = { key, text };
    const matching = current.current.columns.find(item => item.notes.some(note => note.id === key));
    if (matching) {
      if (!protectedStorage) {
        if (matching.notes.find(note => note.id === key).text === text) {
          draftAcks.current.set(key, { ...draft, columnId: matching.id, noteId: key });
        }
        persist(JSON.stringify(current.current), draft);
      }
    } else {
      addNote(column, text, draft);
    }
  }

  async function recoverPending(key, action, automatic = false) {
    setRecoveryNotice(null);
    if (!isPendingKey(key)) return false;
    if (action === "download") {
      const saved = readPendingBoard(() => localStorage, key);
      if (saved) download(saved.raw, "sticky-columns-pending.json");
      else setRecoveryNotice("This pending board could not be read.");
      return false;
    }
    let opened = false;
    const result = await withInactiveOwner(ownerOf(key, PENDING_PREFIX), async () => {
      if (action === "discard") {
        if (confirm("Discard this pending board?") && !removeStored(() => localStorage, key)) {
          setRecoveryNotice("This pending board could not be discarded. You can still try downloading a copy.");
        }
        return;
      }
      if (pendingSave.current) {
        setRecoveryNotice("A save is in progress. Try opening the pending board after saving finishes.");
        return;
      }
      const saved = readPendingBoard(() => localStorage, key);
      if (!saved) {
        if (automatic) removeStored(() => sessionStorage, PENDING_KEY);
        setRecoveryNotice("This pending board could not be read.");
        return;
      }
      if (!automatic && !confirm("Replace the board on screen with this pending copy? Export the current board first if you need it.")) return;
      if (setData(saved.board, { replace: true, source: { ...saved, key } })) {
        opened = true;
        setBoardGeneration(value => value + 1);
        protectStorage(false);
        await saveQueue.current;
      }
    });
    if (result === "busy") {
      setRecoveryNotice("Another tab is using this pending board. Try again when that tab finishes.");
    } else if (result === "unavailable") {
      setRecoveryNotice("Browser storage could not reserve this pending board. You can still download a copy.");
    }
    refreshStorage(version => version + 1);
    return opened;
  }

  return (
    <div>
      {journalFailed && <div role="status">Pending changes could not be backed up. Export before closing this tab.</div>}
      {recoveryNotice && <div role="status">{recoveryNotice}</div>}
      {pendingKeys.length > 0 && (
        <details>
          <summary>Recover pending board saves</summary>
          <ol>
            {pendingKeys.map(key => (
              <li key={key}>
                <button className="btn" onClick={() => recoverPending(key, "resume")}>Open pending board</button>
                <button className="btn" onClick={() => recoverPending(key, "download")}>Download pending board</button>
                <button className="btn" onClick={() => recoverPending(key, "discard")}>Discard pending board</button>
              </li>
            ))}
          </ol>
        </details>
      )}
      {protectedStorage && (
        <div role="status">
          {storageRecovery.raw !== undefined
            ? "Saved board is unreadable and has been preserved."
            : "Saved board could not be read. Existing storage is protected."}
          {" Changes are in memory. Export this board to keep it, or import a valid backup to resume saving. "}
          {storageRecovery.raw !== undefined && (
            <button className="btn" onClick={() => download(storageRecovery.raw, "sticky-columns-recovery.json")}>
              Download original data
            </button>
          )}
        </div>
      )}
      {saveStatus === "failed" && <div role="status">Board could not be saved. Export a copy to keep your changes.</div>}
      {saveStatus === "conflict" && (
        <div role="status">
          Another tab saved a different board. Export this board to keep your edits, then reload to open the saved board.
        </div>
      )}
      {draftWriteErrors.size > 0 && <div role="status">A draft could not be saved. Copy it before closing this tab.</div>}
      {Object.keys(visibleDrafts).length > 0 && (
        <details>
          <summary>Recover note drafts</summary>
          {Object.entries(visibleDrafts).map(([key, text]) => (
            <div key={key}>
              <pre className="recovered-draft">{text}</pre>
              {data.columns.length > 0 && (
                <ColumnSelect label="Restore draft as a new note" columns={data.columns}
                  onSelect={column => {
                    const action = () => restoreDraft(column, key, text);
                    if (ownerOf(key, DRAFT_PREFIX) === writer) action();
                    else void withInactiveOwner(ownerOf(key, DRAFT_PREFIX), action);
                  }} />
              )}
              <button className="btn" onClick={() => {
                const action = () => { if (confirm("Discard this recovered draft?")) forgetDraft(key); };
                if (ownerOf(key, DRAFT_PREFIX) === writer) action();
                else void withInactiveOwner(ownerOf(key, DRAFT_PREFIX), action);
              }}>Discard draft</button>
            </div>
          ))}
        </details>
      )}
      {(recoveryFile || (protectedStorage && (storageRecovery.overLimit || storageRecovery.legacyColors))) && (
        <button className="btn" onClick={previewRecovery}>Preview recovery exports</button>
      )}
      {recoveryFile && (
        <button className="btn" onClick={() => download(recoveryFile, "sticky-columns-original.json")}>Download original board</button>
      )}
      {recovery && (
        <section className="recovery-exports" aria-label="Recovery exports">
          <p>Review the changes below. Each numbered file can be imported separately and replaces the board only after confirmation.</p>
          {recovery.length > RECOVERY_PAGE_SIZE && (
            <div className="row">
              <button className="btn" disabled={recoveryPage === 0} onClick={() => setRecoveryPage(page => page - 1)}>Previous page</button>
              <span role="status">Page {recoveryPage + 1} of {Math.ceil(recovery.length / RECOVERY_PAGE_SIZE)}</span>
              <button className="btn" disabled={(recoveryPage + 1) * RECOVERY_PAGE_SIZE >= recovery.length}
                onClick={() => setRecoveryPage(page => page + 1)}>Next page</button>
            </div>
          )}
          <ol start={recoveryPage * RECOVERY_PAGE_SIZE + 1}>
            {recovery.slice(recoveryPage * RECOVERY_PAGE_SIZE, (recoveryPage + 1) * RECOVERY_PAGE_SIZE).map((part, offset) => {
              const index = recoveryPage * RECOVERY_PAGE_SIZE + offset;
              return (
                <li key={index}>
                  {part.columns.map(column => (
                    <div key={column.column}>
                      {column.name}
                      {column.convertedColor && ` (Legacy color converted to ${column.convertedColor}.)`}
                      {column.shortenedTitle && " (The full title starts the recovered column as note text.)"}
                      {column.splitNotes > 0 && ` (${column.splitNotes} long note(s) split into consecutive notes.)`}
                    </div>
                  ))}
                  <button className="btn" onClick={() => download(part.raw, `sticky-columns-recovery-${index + 1}.json`)}>Download part {index + 1}</button>
                </li>
              );
            })}
          </ol>
        </section>
      )}
      <dialog id="reorderDialog" aria-labelledby="reorderTitle">
        <h2 id="reorderTitle">Reorder columns</h2>
        <ol className="reorder-list">
          {data.columns.map((column, index) => (
            <li key={column.id}>
              <span>{column.name}</span>
              <div className="row">
                {[-1, 1].map(direction => {
                  const label = direction < 0 ? "Move up" : "Move down";
                  const target = index + direction;
                  return (
                    <button key={direction} className="btn" type="button"
                      aria-label={`${label}: ${column.name}`}
                      disabled={target < 0 || target >= data.columns.length}
                      onClick={event => {
                        const control = event.currentTarget;
                        const controls = control.parentElement;
                        const dialog = control.closest("dialog");
                        if (reorderColumn(index, target)) requestAnimationFrame(() => {
                          const focused = document.activeElement;
                          if (dialog.open && (focused === control || (focused === document.body && control.disabled))) {
                            (control.disabled ? controls.querySelector("button:enabled") : control)?.focus();
                          }
                        });
                      }}>
                      {label}
                    </button>
                  );
                })}
              </div>
            </li>
          ))}
        </ol>
        <form method="dialog"><button className="btn" autoFocus>Done</button></form>
      </dialog>
      {data.columns.length===0 ? (
        <EmptyState onAdd={addColumn} />
      ) : (
        <div className="grid" key={boardGeneration}>
          {data.columns.map((col, idx) => (
            <Column key={col.id}
              column={col}
              onColDragEnd={() => { colDragInfo.current = null; }}
              onRename={(name)=> setColumnName(col.id, name)}
              onDraftEdit={markDraftEdited}
              onColor={(color)=> setColumnColor(col.id, color)}
              onDelete={()=> deleteColumn(col)}
              onAddNote={()=> addNote(col.id, "")}
              // note dnd
              onDropNote={onDropNoteToColumn(col.id)}
              onAllowNoteDrop={allowNoteDrop}
              // column dnd
              onColDragStart={onColDragStart(idx)}
              onColDragOver={onColDragOver(idx)}
              onColDrop={onColDrop(idx)}
            >
              {col.notes.map(note => (
                <NoteCard key={note.id}
                  note={note}
                  color={col.color}
                  destinations={data.columns.filter(column => column.id !== col.id)}
                  onMove={to => {
                    if (moveNote(col.id, note.id, to)) {
                      requestAnimationFrame(() => document.getElementById("column-" + to)?.focus());
                    }
                  }}
                  draggable
                  onDragEnd={() => { noteDragInfo.current = null; }}
                  onDragStart={onNoteDragStart(col.id, note.id)}
                  onDelete={()=> deleteNote(col.id, note.id)}
                  draftPrefix={DRAFT_PREFIX + writer + ":"}
                  onDraft={saveDraft}
                  onChange={(text, draft)=> updateNote(col.id, note.id, text, draft)}
                />
              ))}
            </Column>
          ))}
        </div>
      )}
    </div>
  );
}

function Column({ column, onColDragEnd, onRename, onDraftEdit, onColor, onDelete, onAddNote, onDropNote, onAllowNoteDrop, onColDragStart, onColDragOver, onColDrop, children }){
  const titleInputId = useId();
  const [editing, setEditing] = useState(false);
  const titleRef = useRef(null);
  const [name, setName] = useState(column.name);
  useEffect(()=> setName(column.name), [column.name]);
  return (
    <div className="col" onDragOver={onColDragOver} onDrop={onColDrop}>
      <div className="col-header" draggable onDragStart={onColDragStart} onDragEnd={onColDragEnd} title="Drag header to move column">
        {editing ? (
          <input id={titleInputId} className="field col-title" maxLength={LIMITS.name} value={name}
            onChange={event => { onDraftEdit(); setName(event.target.value); }}
            onBlur={()=> { setEditing(false); onRename(name.trim() || column.name); }}
            onKeyDown={e=> { if(e.key==='Enter'){ e.currentTarget.blur(); requestAnimationFrame(() => titleRef.current?.focus()); } }} autoFocus />
        ) : (
          <button ref={titleRef} id={"column-" + column.id} type="button" className="col-title col-rename" onClick={()=> setEditing(true)} title="click to edit">{column.name}</button>
        )}
        <div className="col-actions">
          <ColorPicker value={column.color} onChange={onColor} />
          <button className="icon" aria-label="Add note" title="Add note" onClick={onAddNote}>➕</button>
          <button className="icon" aria-label="Delete column" title="Delete column" onClick={onDelete}>🗑️</button>

        </div>
      </div>
      <div className="droppable" onDragOver={onAllowNoteDrop} onDrop={onDropNote}>
        <div className="space-2">{children}</div>
      </div>
    </div>
  );
}

function NoteCard({ note, color, destinations, onMove, onDelete, draftPrefix, onDraft, onChange, ...dragProps }){
  const noteInputId = useId();
  const [editing, setEditing] = useState(note.text.trim()==="");
  const editRef = useRef(null);
  const draftKey = useRef(null);
  const [text, setText] = useState(note.text);
  useEffect(()=> setText(note.text), [note.text]);
  return (
    <div className="note" style={{ backgroundColor: PALETTE[color][0], borderColor: PALETTE[color][1] }} {...dragProps}>
      {editing ? (
        <textarea id={noteInputId} aria-label="Note text" maxLength={LIMITS.text} className="field"
          style={{width:'100%', border:'1px solid rgba(0,0,0,0.06)'}}
          value={text} placeholder="Type your note..." rows={3} autoFocus
          onChange={event => {
            draftKey.current ??= draftPrefix + uniqueId();
            const next = event.target.value;
            setText(next);
            onDraft(draftKey.current, next);
          }}
          onBlur={() => {
            const draft = draftKey.current && { key: draftKey.current, text };
            if ((!draft && text === note.text) || onChange(text, draft)) {
              draftKey.current = null;
              setEditing(false);
            }
          }}
          onKeyDown={event => {
            if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
              event.preventDefault();
              event.currentTarget.blur();
              requestAnimationFrame(() => editRef.current?.focus());
            }
          }} />
      ) : (
        <div>
          <button ref={editRef} type="button" className="note-text" title="click to edit" onClick={()=> setEditing(true)}>{note.text || (<em className="muted">(empty)</em>)}</button>
          <div className="foot">
            <span className="badge">Drag to move</span>
            {destinations.length > 0 && (
              <ColumnSelect label="Change Status" className="change-status" columns={destinations} onSelect={onMove} />
            )}
            <button className="icon" onClick={onDelete} aria-label="Delete" title="Delete">🗑️</button>
          </div>
        </div>
      )}
    </div>
  );
}

function ColumnSelect({ label, placeholder = label, columns, onSelect, className }) {
  const selectId = useId();
  return (
    <select id={selectId} className={className} aria-label={label} value="" onChange={event => onSelect(event.target.value)}>
      <option value="" disabled>{placeholder}</option>
      {columns.map(column => <option key={column.id} value={column.id}>{column.name}</option>)}
    </select>
  );
}

function ColorPicker({ value, onChange }){
  return (
    <div className="row" style={{gap:4}}>
      {COLORS.map(c => (
        <button key={c} type="button" aria-label={c} aria-pressed={value === c} className={`pill ${value===c? 'ring':''}`} title={c} style={{background: PALETTE[c][0], borderColor: PALETTE[c][1]}} onClick={()=> onChange(c)} />
      ))}
    </div>
  );
}

function EmptyState({ onAdd }){
  return (
    <div className="empty">
      <div style={{fontSize:56}}>🗒️</div>
      <div style={{fontSize:18,fontWeight:600}}>No columns yet</div>
      <div className="muted" style={{maxWidth:420,fontSize:14}}>Create your first column. Everything is stored locally in your browser and never leaves your device.</div>
      <button className="btn" onClick={onAdd}>Create Column</button>
    </div>
  );
}

function toggleTheme(){
  const html = document.documentElement;
  const next = html.getAttribute('data-theme') === 'dark' ? 'light' : 'dark';
  html.setAttribute('data-theme', next);
  try { localStorage.setItem(THEME_KEY, next); } catch {}
}

function SiteFooter(){
  const { useEffect, useState } = React;
  const [now, setNow] = useState(new Date());
  useEffect(()=>{ const id = setInterval(()=> setNow(new Date()), 1000); return ()=> clearInterval(id); },[]);
  const formatted = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'medium' }).format(now);
  useEffect(()=>{
    const t = document.getElementById('footer-datetime'); if(t) t.textContent = formatted;
    const a = document.getElementById('footer-link'); if(a){ a.href = WEBSITE_URL; a.textContent = WEBSITE_TEXT; }
  }, [formatted]);
  return null;
}

const root = createRoot(document.getElementById('app-root'));
const initial = readBoard(() => localStorage, STORAGE_KEY);
void compactRevision(initial.stored ?? initial.raw ?? null).then(initialRevision => {
  root.render(<><App initial={initial} initialRevision={initialRevision} /><SiteFooter /></>);
});
