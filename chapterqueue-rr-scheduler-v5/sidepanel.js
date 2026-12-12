// ChapterQueue v4.0 — Side Panel UI Controller
const KEYS = {
  settings: "cq_v4_settings",
  chapters: "cq_v4_chapters",
  run: "cq_v4_run",
  ledger: "cq_v4_ledger"
};
const PAGE_SIZE = 40;

let appState = null;
let currentPage = 1;
let isImporting = false;
let schedDebounce = null;
let pasteDebounce = null;
let lastScanResult = null;

const $ = (id) => document.getElementById(id);

function escapeHtml(s) {
  return String(s || "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

function defaultStartDate() {
  const d = new Date(Date.now() + 24 * 3600 * 1000);
  const pad = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

function parseFictionId(raw) {
  const str = String(raw || "").trim();
  if (/^\d+$/.test(str)) return str;
  const m =
    str.match(/royalroad\.com\/(?:author-dashboard\/[^?#]*?\/|fiction\/)(\d+)/i) ||
    str.match(/[?&]fictionId=(\d+)/i);
  return m ? m[1] : "";
}

function showBanner(kind, message, actions = []) {
  const wrap = $("bannerWrap");
  if (!message) {
    wrap.classList.remove("show");
    wrap.innerHTML = "";
    return;
  }
  const cls = kind === "err" ? "err-box" : kind === "warn" ? "warn-box" : "ok-box";
  wrap.innerHTML = `<div class="${cls}"><div>${escapeHtml(message)}</div><div id="bannerBtns" class="banner-actions"></div></div>`;
  const btnBox = $("bannerBtns");
  for (const act of actions) {
    const b = document.createElement("button");
    b.className = "small";
    b.textContent = act.label;
    b.onclick = act.onClick;
    btnBox.appendChild(b);
  }
  const closeBtn = document.createElement("button");
  closeBtn.className = "small";
  closeBtn.textContent = "Dismiss";
  closeBtn.onclick = () => showBanner("", "");
  btnBox.appendChild(closeBtn);
  wrap.classList.add("show");
}

async function loadState(syncInputs = true) {
  const res = await chrome.storage.local.get([KEYS.settings, KEYS.chapters, KEYS.run, KEYS.ledger]);
  const rawS = res[KEYS.settings] || {};
  const settings = {
    fictionId: "",
    fictionUrl: "",
    actionMode: "schedule",
    startFromChapter: 1,
    endAtChapter: 0,
    startDate: defaultStartDate(),
    startTime: "18:00",
    cadenceMode: "weekdays",
    weekdays: { mon: 1, tue: 1, wed: 1, thu: 1, fri: 1, sat: 1, sun: 1, ...(rawS.weekdays || {}) },
    sameDayGapHours: 6,
    intervalHours: 24,
    cooldownSec: 5,
    maxPerRun: 250,
    dateFormat: "auto",
    preNoteHtml: "",
    postNoteHtml: "",
    advanceFooterHtml: "",
    advanceFooterEvery: 1,
    selectors: { title: "", content: "", preNote: "", postNote: "", scheduleInput: "", scheduleBtn: "", publishBtn: "", draftBtn: "", ...(rawS.selectors || {}) },
    ...rawS,
    weekdays: { mon: 1, tue: 1, wed: 1, thu: 1, fri: 1, sat: 1, sun: 1, ...(rawS.weekdays || {}) },
    selectors: { title: "", content: "", preNote: "", postNote: "", scheduleInput: "", scheduleBtn: "", publishBtn: "", draftBtn: "", ...(rawS.selectors || {}) }
  };
  if (!settings.startDate) settings.startDate = defaultStartDate();

  appState = {
    settings,
    chapters: Array.isArray(res[KEYS.chapters]) ? res[KEYS.chapters] : [],
    run: res[KEYS.run] || { active: false, paused: false, statusText: "Idle", lastLog: [] },
    ledger: res[KEYS.ledger] || {}
  };
  if (syncInputs) syncInputsFromState();
  renderAll();
}

async function saveSettingsOnly() {
  await chrome.storage.local.set({ [KEYS.settings]: appState.settings });
}

async function saveChaptersOnly() {
  await chrome.storage.local.set({ [KEYS.chapters]: appState.chapters });
}

function syncInputsFromState() {
  const s = appState.settings;
  $("fictionInput").value = s.fictionId || "";
  $("startFromChapter").value = s.startFromChapter ?? 1;
  $("endAtChapter").value = s.endAtChapter ?? 0;
  $("startDate").value = s.startDate || defaultStartDate();
  $("startTime").value = s.startTime || "18:00";
  $("cadenceMode").value = s.cadenceMode || "weekdays";
  $("sameDayGapHours").value = s.sameDayGapHours || 6;
  $("intervalHours").value = s.intervalHours || 24;
  $("actionMode").value = s.actionMode || "schedule";
  for (const k of ["mon", "tue", "wed", "thu", "fri", "sat", "sun"]) {
    const el = $(`wd-${k}`);
    if (el) el.value = s.weekdays[k] != null ? s.weekdays[k] : 1;
  }
  toggleCadenceUI();

  $("preNoteHtml").value = s.preNoteHtml || "";
  $("postNoteHtml").value = s.postNoteHtml || "";
  $("advanceFooterHtml").value = s.advanceFooterHtml || "";
  $("advanceFooterEvery").value = s.advanceFooterEvery || 1;

  $("dateFormat").value = s.dateFormat || "auto";
  $("cooldownSec").value = s.cooldownSec || 5;
  $("maxPerRun").value = s.maxPerRun ?? 250;
  $("selSchedule").value = s.selectors.scheduleInput || "";
  $("selTitle").value = s.selectors.title || "";
  $("selScheduleBtn").value = s.selectors.scheduleBtn || "";
}

function toggleCadenceUI() {
  const isWd = $("cadenceMode").value === "weekdays";
  $("weekdaysWrap").style.display = isWd ? "grid" : "none";
  $("sameDayGapWrap").style.display = isWd ? "block" : "none";
  $("intervalWrap").style.display = isWd ? "none" : "block";
}

function renderAll() {
  renderBadgeAndLiveBar();
  renderKPIsAndQueue();
  renderScheduleSummary();
}

function renderBadgeAndLiveBar() {
  const r = appState.run || {};
  const badge = $("runBadge");
  const pauseBtn = $("pauseRunBtn");
  const startBtn = $("startRunBtn");

  if (r.active && !r.paused) {
    badge.className = "badge run";
    badge.textContent = "Running";
    pauseBtn.textContent = "⏸ Pause";
    startBtn.disabled = true;
  } else if (r.active && r.paused) {
    badge.className = "badge warn";
    badge.textContent = "Paused";
    pauseBtn.textContent = "▶ Resume";
    startBtn.disabled = true;
  } else {
    badge.className = "badge";
    badge.textContent = "Idle";
    pauseBtn.textContent = "⏸ Pause";
    startBtn.disabled = false;
  }

  const liveBar = $("liveBar");
  if (r.active) {
    liveBar.classList.add("show");
    const total = Math.max(1, r.totalAtStart || 1);
    const done = r.processedThisRun || 0;
    const pct = Math.min(100, Math.round((done / total) * 100));
    $("liveStatusText").textContent = r.statusText || "Running...";
    $("liveProgressLabel").textContent = `${done} / ${total}`;
    $("liveProgressFill").style.width = `${pct}%`;
  } else {
    liveBar.classList.remove("show");
  }

  const logs = r.lastLog || [];
  $("runLog").textContent = logs.length ? logs.join("\n") : "Ready. Drop your Google Drive .zip or paste text in Tab 1.";
}

function renderScheduleSummary() {
  const pending = appState.chapters.filter((c) => c.status === "pending");
  if (!pending.length) {
    $("scheduleSummary").textContent = "No pending chapters in range.";
    return;
  }
  const first = pending[0];
  const last = pending[pending.length - 1];
  $("scheduleSummary").textContent =
    `${pending.length} pending (Ch #${first.chapterNum}–#${last.chapterNum}) • ${ChapterScheduler.formatHuman(first.scheduledIso)} → ${ChapterScheduler.formatHuman(last.scheduledIso)}`;
}

function renderKPIsAndQueue() {
  const chs = appState.chapters || [];
  let pending = 0, done = 0, skipped = 0, errs = 0;
  for (const c of chs) {
    if (c.status === "pending" || c.status === "running") pending++;
    else if (c.status === "scheduled" || c.status === "drafted") done++;
    else if (c.status === "skipped") skipped++;
    else if (c.status === "error" || c.status === "uncertain") errs++;
  }
  $("kpiTotal").textContent = String(chs.length);
  $("kpiPending").textContent = String(pending);
  $("kpiDone").textContent = String(done);
  $("kpiSkipped").textContent = String(skipped);
  $("kpiErr").textContent = String(errs);

  const q = ($("searchQueue").value || "").trim().toLowerCase();
  const filtered = q
    ? chs.filter((c) => (c.title || "").toLowerCase().includes(q) || String(c.chapterNum).includes(q) || (c.status || "").includes(q))
    : chs;

  const totalPages = Math.max(1, Math.ceil(filtered.length / PAGE_SIZE));
  if (currentPage > totalPages) currentPage = totalPages;
  const slice = filtered.slice((currentPage - 1) * PAGE_SIZE, currentPage * PAGE_SIZE);
  $("pageInfo").textContent = `Page ${currentPage} / ${totalPages} (${filtered.length})`;

  const list = $("queueList");
  list.innerHTML = "";
  if (!slice.length) {
    list.innerHTML = `<div class="muted" style="text-align:center; padding:16px;">No chapters queued yet. Go to Tab 1 to drop your .zip/.docx files or paste text.</div>`;
    return;
  }

  const frag = document.createDocumentFragment();
  for (const ch of slice) {
    const row = document.createElement("div");
    row.className = "ch-item";

    let badgeClass = "badge";
    if (ch.status === "scheduled" || ch.status === "drafted") badgeClass = "badge ok";
    else if (ch.status === "running") badgeClass = "badge run";
    else if (ch.status === "error" || ch.status === "uncertain") badgeClass = "badge err";
    else if (ch.status === "skipped") badgeClass = "badge warn";

    const schedText = ch.scheduledIso
      ? ChapterScheduler.formatHuman(ch.scheduledIso)
      : `<span class="amber">Unscheduled</span>`;

    const meta = document.createElement("div");
    meta.className = "ch-meta";
    meta.innerHTML = `
      <div class="ch-title">#${ch.chapterNum} — ${escapeHtml(ch.title)}</div>
      <div class="ch-sub">${(ch.wordCount || 0).toLocaleString()} words • ${schedText}</div>
      ${ch.error ? `<div class="ch-err">${escapeHtml(ch.error)}</div>` : ""}
    `;

    const right = document.createElement("div");
    right.style.display = "flex";
    right.style.alignItems = "center";
    right.style.gap = "4px";
    const stBadge = document.createElement("span");
    stBadge.className = badgeClass;
    stBadge.textContent = ch.status;
    right.appendChild(stBadge);

    if (["error", "uncertain", "skipped"].includes(ch.status) || (ch.status === "running" && !appState.run.active)) {
      const retryBtn = document.createElement("button");
      retryBtn.className = "small";
      retryBtn.textContent = "Reset";
      retryBtn.onclick = async () => {
        ch.status = "pending";
        ch.error = "";
        await applyScheduleFromInputs();
      };
      right.appendChild(retryBtn);
    }

    const delBtn = document.createElement("button");
    delBtn.className = "small";
    delBtn.textContent = "×";
    delBtn.onclick = async () => {
      appState.chapters = appState.chapters.filter((x) => x.id !== ch.id);
      await CQDB.deleteBodies([ch.id]);
      await applyScheduleFromInputs();
    };
    right.appendChild(delBtn);

    row.appendChild(meta);
    row.appendChild(right);
    frag.appendChild(row);
  }
  list.appendChild(frag);
}

// ===========================================================================
// AUTO-APPLY SCHEDULE DATES ON EVERY SETTING CHANGE
// ===========================================================================

async function applyScheduleFromInputs() {
  if (!appState) return;
  const s = appState.settings;
  s.startFromChapter = Math.max(0, parseInt($("startFromChapter").value, 10) || 0);
  s.endAtChapter = Math.max(0, parseInt($("endAtChapter").value, 10) || 0);
  s.startDate = $("startDate").value || defaultStartDate();
  s.startTime = $("startTime").value || "18:00";
  s.cadenceMode = $("cadenceMode").value;
  s.sameDayGapHours = Math.max(1, parseInt($("sameDayGapHours").value, 10) || 6);
  s.intervalHours = Math.max(1, parseInt($("intervalHours").value, 10) || 24);
  for (const k of ["mon", "tue", "wed", "thu", "fri", "sat", "sun"]) {
    s.weekdays[k] = Math.max(0, parseInt($(`wd-${k}`).value, 10) || 0);
  }

  const res = ChapterScheduler.applyScheduleToChapters(appState.chapters, {
    startFromChapter: s.startFromChapter,
    endAtChapter: s.endAtChapter,
    startDate: s.startDate,
    startTime: s.startTime,
    mode: s.cadenceMode,
    weekdays: s.weekdays,
    sameDayGapHours: s.sameDayGapHours,
    intervalHours: s.intervalHours
  });
  appState.chapters = res.chapters;

  const warnEl = $("scheduleWarn");
  const msgs = [...(res.warnings || [])];
  if (res.error) msgs.unshift(res.error);

  const firstPending = appState.chapters.find((c) => c.status === "pending");
  if (firstPending && firstPending.scheduledIso) {
    const d = ChapterScheduler.parseLocalISO(firstPending.scheduledIso);
    if (d && d.getTime() < Date.now() + 180000) {
      msgs.push(`First release (${ChapterScheduler.formatHuman(firstPending.scheduledIso)}) is in the past or < 3 min away. Pick a future date/time.`);
    }
  }
  if (msgs.length) {
    warnEl.style.display = "block";
    warnEl.textContent = `⚠ ${msgs.join(" ")}`;
  } else {
    warnEl.style.display = "none";
  }

  await Promise.all([saveSettingsOnly(), saveChaptersOnly()]);
  renderAll();
}

function scheduleAutoApply() {
  clearTimeout(schedDebounce);
  schedDebounce = setTimeout(() => applyScheduleFromInputs(), 150);
}

// ===========================================================================
// IMPORTING FILES / FOLDERS / GOOGLE DRIVE ZIP64 — 1 FILE = 1 CHAPTER
// ===========================================================================

async function collectFilesFromDataTransfer(dt) {
  const out = [];
  const items = dt.items ? Array.from(dt.items) : [];
  const entries = items.map((it) => (it.webkitGetAsEntry ? it.webkitGetAsEntry() : null)).filter(Boolean);

  if (entries.length) {
    const walk = async (entry) => {
      if (entry.isFile) {
        const file = await new Promise((res, rej) => entry.file(res, rej));
        out.push(file);
      } else if (entry.isDirectory) {
        const reader = entry.createReader();
        while (true) {
          const batch = await new Promise((res, rej) => reader.readEntries(res, rej));
          if (!batch.length) break;
          for (const child of batch) await walk(child);
        }
      }
    };
    for (const e of entries) await walk(e);
    return out;
  }
  return Array.from(dt.files || []);
}

async function handleImportedFiles(files) {
  if (!files || !files.length || isImporting) return;
  isImporting = true;
  const errors = [];
  try {
    $("fileStatus").textContent = `Reading ${files.length} file(s)...`;
    const extractedItems = [];

    for (const f of files) {
      const lower = f.name.toLowerCase();
      try {
        const buf = await f.arrayBuffer();
        if (lower.endsWith(".zip")) {
          const entries = await ZipDocx.readZipEntries(buf);
          for (const e of entries) {
            if (e.name.includes("__MACOSX") || e.name.split("/").pop().startsWith(".")) continue;
            const ext = e.name.split(".").pop().toLowerCase();
            if (["docx", "txt", "md", "html", "htm"].includes(ext)) {
              extractedItems.push({
                name: e.name,
                ext,
                buffer: e.data.buffer.slice(e.data.byteOffset, e.data.byteOffset + e.data.byteLength)
              });
            }
          }
        } else {
          const ext = lower.split(".").pop();
          if (["docx", "txt", "md", "html", "htm"].includes(ext)) {
            extractedItems.push({ name: f.name, ext, buffer: buf });
          }
        }
      } catch (err) {
        errors.push(`${f.name}: ${err.message}`);
      }
    }

    if (!extractedItems.length) {
      showBanner("err", errors.length ? `Import failed: ${errors[0]}` : "No supported .docx / .txt / .md / .html files found.");
      $("fileStatus").textContent = "No chapters imported.";
      return;
    }

    const sorted = ChapterSplitter.naturalSortFiles(extractedItems);
    const strip = $("stripMarkers").checked;
    const newChapters = [];
    const bodiesToSave = [];
    const decoder = new TextDecoder("utf-8");

    for (let i = 0; i < sorted.length; i++) {
      const item = sorted[i];
      const meta = ChapterSplitter.parseChapterFromFilename(item.name, appState.chapters.length + i + 1);
      try {
        let splitList = [];
        if (item.ext === "docx") {
          const doc = await ZipDocx.parseDocxToHtml(item.buffer);
          splitList = ChapterSplitter.splitDocxParagraphs(doc.paragraphs, meta, strip);
        } else if (item.ext === "html" || item.ext === "htm") {
          const rawHtml = decoder.decode(item.buffer);
          const parsedDoc = new DOMParser().parseFromString(rawHtml, "text/html");
          parsedDoc.querySelectorAll("script, style, meta, link").forEach((n) => n.remove());
          const bodyHtml = parsedDoc.body ? parsedDoc.body.innerHTML.trim() : rawHtml;
          splitList = [{ chapterNum: meta.chapterNum, title: meta.title, contentHtml: bodyHtml, wordCount: ChapterSplitter.countWords(bodyHtml, true) }];
        } else {
          const rawTxt = decoder.decode(item.buffer);
          const maybeSplit = ChapterSplitter.splitText(rawTxt, { mode: "auto", startNum: meta.chapterNum, stripMarkers: strip });
          if (maybeSplit.length >= 2) {
            splitList = maybeSplit;
          } else {
            const clean = ChapterSplitter.cleanNoiseLines(rawTxt, strip);
            splitList = [{ chapterNum: meta.chapterNum, title: meta.title, contentHtml: ChapterSplitter.plainToHtml(clean), wordCount: ChapterSplitter.countWords(clean, false) }];
          }
        }

        for (let k = 0; k < splitList.length; k++) {
          const sc = splitList[k];
          const id = `ch_${Date.now()}_${i}_${k}_${Math.random().toString(36).slice(2, 7)}`;
          const hash = await ChapterSplitter.sha256Hex(sc.contentHtml);
          newChapters.push({
            id,
            order: appState.chapters.length + newChapters.length,
            chapterNum: sc.chapterNum,
            title: sc.title,
            wordCount: sc.wordCount,
            status: "pending",
            scheduledIso: "",
            error: ""
          });
          bodiesToSave.push({ id, contentHtml: sc.contentHtml, contentHash: hash });
        }
      } catch (err) {
        errors.push(`${item.name}: ${err.message}`);
      }
    }

    await CQDB.putBodiesBatch(bodiesToSave);
    appState.chapters = ChapterScheduler.sortChapters([...appState.chapters, ...newChapters]);
    appState.chapters.forEach((c, idx) => { c.order = idx; });

    await applyScheduleFromInputs();
    const mergedWarns = ChapterSplitter.detectMergedWarning(newChapters);
    if (mergedWarns.length) {
      showBanner("warn", `Imported ${newChapters.length} chapter(s), but warning: ${mergedWarns[0]}`);
    } else if (errors.length) {
      showBanner("warn", `Imported ${newChapters.length} chapter(s) with ${errors.length} error(s): ${errors[0]}`);
    } else {
      showBanner("ok", `Imported ${newChapters.length} separate chapters and applied your schedule!`);
    }
    $("fileStatus").textContent = `Imported ${newChapters.length} chapter(s).`;
    switchTab("schedule");
  } catch (err) {
    showBanner("err", `Import crashed: ${err.message || String(err)}`);
    $("fileStatus").textContent = "Import failed.";
  } finally {
    $("fileInput").value = "";
    isImporting = false;
  }
}

// ===========================================================================
// PASTE SPLITTER
// ===========================================================================

function computePasteSplit() {
  const raw = $("pasteArea").value;
  if (!raw.trim()) {
    $("pastePreview").textContent = "";
    $("pasteWarn").style.display = "none";
    return [];
  }
  try {
    const chapters = ChapterSplitter.splitText(raw, {
      mode: $("splitMode").value,
      startNum: Math.max(0, parseInt($("pasteStartNum").value, 10) || 1),
      customRegex: $("customRegex").value,
      stripMarkers: $("stripMarkers").checked
    });
    const totalWords = chapters.reduce((s, c) => s + (c.wordCount || 0), 0);
    const sample = chapters.slice(0, 4).map((c) => `#${c.chapterNum} (${c.wordCount}w)`).join(", ");
    $("pastePreview").textContent = `Detected ${chapters.length} chapter(s) • ${totalWords.toLocaleString()} words: ${sample}${chapters.length > 4 ? " ..." : ""}`;
    const warns = ChapterSplitter.detectMergedWarning(chapters);
    if (warns.length) {
      $("pasteWarn").style.display = "block";
      $("pasteWarn").textContent = `⚠ Guardrail: ${warns[0]} Try another Split Mode or add "Chapter N" headings.`;
    } else {
      $("pasteWarn").style.display = "none";
    }
    return chapters;
  } catch (err) {
    $("pasteWarn").style.display = "block";
    $("pasteWarn").textContent = `⚠ ${err.message}`;
    return [];
  }
}

async function addPastedChaptersToQueue() {
  if (isImporting) return;
  const chapters = computePasteSplit();
  if (!chapters.length) return;
  isImporting = true;
  $("addToQueueBtn").disabled = true;
  try {
    const metaList = [];
    const bodyList = [];
    for (let i = 0; i < chapters.length; i++) {
      const c = chapters[i];
      const id = `ch_${Date.now()}_${i}_${Math.random().toString(36).slice(2, 7)}`;
      const hash = await ChapterSplitter.sha256Hex(c.contentHtml);
      metaList.push({
        id,
        order: appState.chapters.length + i,
        chapterNum: c.chapterNum,
        title: c.title,
        wordCount: c.wordCount,
        status: "pending",
        scheduledIso: "",
        error: ""
      });
      bodyList.push({ id, contentHtml: c.contentHtml, contentHash: hash });
    }
    await CQDB.putBodiesBatch(bodyList);
    appState.chapters = ChapterScheduler.sortChapters([...appState.chapters, ...metaList]);
    appState.chapters.forEach((c, idx) => { c.order = idx; });
    $("pasteArea").value = "";
    $("pastePreview").textContent = "";
    $("pasteWarn").style.display = "none";
    await applyScheduleFromInputs();
    showBanner("ok", `Added ${metaList.length} chapter(s) to queue and applied schedule!`);
    switchTab("schedule");
  } finally {
    $("addToQueueBtn").disabled = false;
    isImporting = false;
  }
}

function switchTab(name) {
  document.querySelectorAll(".tab-btn").forEach((b) => b.classList.toggle("active", b.dataset.tab === name));
  document.querySelectorAll(".tab-pane").forEach((p) => p.classList.toggle("active", p.id === `tab-${name}`));
}

// ===========================================================================
// INITIALIZATION & EVENT BINDINGS (strictly after loadState resolves!)
// ===========================================================================

async function init() {
  await loadState(true);

  // Prevent browser from navigating away if user drops file outside dropzone
  window.addEventListener("dragover", (e) => e.preventDefault());
  window.addEventListener("drop", (e) => e.preventDefault());

  document.querySelectorAll(".tab-btn").forEach((btn) => {
    btn.addEventListener("click", () => switchTab(btn.dataset.tab));
  });

  $("fictionInput").addEventListener("change", async () => {
    const raw = $("fictionInput").value.trim();
    if (!raw) { appState.settings.fictionId = ""; await saveSettingsOnly(); return; }
    const id = parseFictionId(raw);
    if (!id) {
      showBanner("err", "Could not read a Royal Road Fiction ID from that input. Paste a numeric ID (e.g. 192807) or a Royal Road URL.");
      return;
    }
    appState.settings.fictionId = id;
    $("fictionInput").value = id;
    await saveSettingsOnly();
    showBanner("ok", `Linked Fiction #${id}.`);
  });

  $("detectBtn").addEventListener("click", async () => {
    const res = await chrome.runtime.sendMessage({ type: "DETECT_FICTION" });
    if (!res || !res.ok) {
      showBanner("err", (res && res.error) || "Could not detect Fiction ID.", [
        { label: "Open RR Dashboard ↗", onClick: () => chrome.runtime.sendMessage({ type: "OPEN_RR_ADD_CHAPTER" }) }
      ]);
      return;
    }
    appState.settings.fictionId = res.fictionId;
    $("fictionInput").value = res.fictionId;
    await saveSettingsOnly();
    showBanner("ok", `Detected Royal Road Fiction #${res.fictionId}!`);
  });

  $("openRrBtn").addEventListener("click", () => {
    const fid = parseFictionId($("fictionInput").value) || appState.settings.fictionId;
    chrome.runtime.sendMessage({ type: "OPEN_RR_ADD_CHAPTER", fictionId: fid });
  });

  const dz = $("dropzone");
  dz.addEventListener("click", () => $("fileInput").click());
  dz.addEventListener("dragover", (e) => { e.preventDefault(); dz.classList.add("dragover"); });
  dz.addEventListener("dragleave", (e) => { if (!dz.contains(e.relatedTarget)) dz.classList.remove("dragover"); });
  dz.addEventListener("drop", async (e) => {
    e.preventDefault();
    dz.classList.remove("dragover");
    const files = await collectFilesFromDataTransfer(e.dataTransfer);
    handleImportedFiles(files);
  });
  $("fileInput").addEventListener("change", (e) => handleImportedFiles(Array.from(e.target.files || [])));

  $("splitMode").addEventListener("change", () => {
    $("customRegexWrap").style.display = $("splitMode").value === "custom" ? "block" : "none";
    computePasteSplit();
  });
  for (const id of ["pasteArea", "pasteStartNum", "customRegex", "stripMarkers"]) {
    $(id).addEventListener("input", () => { clearTimeout(pasteDebounce); pasteDebounce = setTimeout(computePasteSplit, 220); });
    $(id).addEventListener("change", computePasteSplit);
  }
  $("addToQueueBtn").addEventListener("click", addPastedChaptersToQueue);

  $("cadenceMode").addEventListener("change", () => { toggleCadenceUI(); scheduleAutoApply(); });
  for (const id of [
    "startFromChapter", "endAtChapter", "startDate", "startTime",
    "sameDayGapHours", "intervalHours",
    "wd-mon", "wd-tue", "wd-wed", "wd-thu", "wd-fri", "wd-sat", "wd-sun"
  ]) {
    $(id).addEventListener("input", scheduleAutoApply);
    $(id).addEventListener("change", scheduleAutoApply);
  }

  $("actionMode").addEventListener("change", async () => {
    appState.settings.actionMode = $("actionMode").value;
    await saveSettingsOnly();
  });

  $("startRunBtn").addEventListener("click", async () => {
    await applyScheduleFromInputs();
    const rawFid = $("fictionInput").value.trim();
    if (rawFid) {
      const parsed = parseFictionId(rawFid);
      if (!parsed) {
        showBanner("err", "Invalid Fiction ID / URL in the top bar.");
        return;
      }
      appState.settings.fictionId = parsed;
      $("fictionInput").value = parsed;
    }
    appState.settings.actionMode = $("actionMode").value;
    await saveSettingsOnly();

    if (!appState.settings.fictionId) {
      showBanner("err", "Enter your Royal Road Fiction ID or click Detect first.", [
        { label: "Detect Open RR Tab", onClick: () => $("detectBtn").click() }
      ]);
      return;
    }

    const startFrom = appState.settings.startFromChapter || 0;
    const endAt = appState.settings.endAtChapter > 0 ? appState.settings.endAtChapter : Infinity;
    const eligible = appState.chapters.filter(
      (c) => c.status === "pending" && c.chapterNum >= startFrom && c.chapterNum <= endAt
    );

    if (!eligible.length) {
      showBanner("warn", "No pending chapters in your selected range.");
      return;
    }

    if (appState.settings.actionMode === "schedule") {
      const pastCh = eligible.find((c) => {
        const d = ChapterScheduler.parseLocalISO(c.scheduledIso);
        return !d || d.getTime() < Date.now() + 180000;
      });
      if (pastCh) {
        showBanner("err", `Chapter #${pastCh.chapterNum} has a missing or past schedule date.`, [
          {
            label: "Shift Start to Tomorrow 18:00",
            onClick: async () => {
              $("startDate").value = defaultStartDate();
              $("startTime").value = "18:00";
              await applyScheduleFromInputs();
              showBanner("ok", "Shifted schedule to tomorrow 18:00. Click Start Queue again.");
            }
          }
        ]);
        return;
      }
    }

    const cap = Number(appState.settings.maxPerRun) || 0;
    if (cap > 0 && eligible.length > cap) {
      showBanner("warn", `You have ${eligible.length} chapters queued, but Max Chapters Per Run is ${cap}.`, [
        {
          label: `Raise Cap to ${eligible.length}`,
          onClick: async () => {
            appState.settings.maxPerRun = eligible.length;
            $("maxPerRun").value = eligible.length;
            await saveSettingsOnly();
            showBanner("ok", `Raised Max Chapters Per Run to ${eligible.length}.`);
          }
        }
      ]);
    } else {
      showBanner("", "");
    }

    await chrome.runtime.sendMessage({ type: "START_RUN" });
  });

  $("pauseRunBtn").addEventListener("click", () => {
    if (appState.run && appState.run.active && appState.run.paused) {
      chrome.runtime.sendMessage({ type: "RESUME_RUN" });
    } else {
      chrome.runtime.sendMessage({ type: "PAUSE_RUN" });
    }
  });

  $("stopRunBtn").addEventListener("click", () => chrome.runtime.sendMessage({ type: "STOP_RUN" }));

  $("testFillActiveBtn").addEventListener("click", async () => {
    await applyScheduleFromInputs();
    const res = await chrome.runtime.sendMessage({ type: "TEST_FILL_ACTIVE_TAB" });
    if (!res || !res.ok || !res.result || !res.result.ok) {
      const errMsg = (res && (res.error || (res.result && res.result.error))) || "Test fill failed.";
      showBanner("err", errMsg, [
        { label: "Open RR Add Chapter ↗", onClick: () => $("openRrBtn").click() },
        { label: "Scan Active Tab", onClick: () => { switchTab("diag"); $("scanTabBtn").click(); } }
      ]);
      return;
    }
    const r = res.result;
    showBanner("ok", `Test Fill PASSED on "${r.title}" (${r.contentLen} chars, Scheduled Release verified: "${r.schedVerifiedValue || "N/A"}")! Ready for Schedule Live.`);
  });

  $("resetErrorsBtn").addEventListener("click", async () => {
    for (const ch of appState.chapters) {
      if (ch.status === "error" || ch.status === "uncertain") {
        ch.status = "pending";
        ch.error = "";
      }
    }
    await applyScheduleFromInputs();
    showBanner("ok", "Reset failed/uncertain chapters back to pending.");
  });

  $("clearQueueBtn").addEventListener("click", async () => {
    appState.chapters = [];
    await CQDB.clearAll();
    await saveChaptersOnly();
    renderAll();
    showBanner("ok", "Queue cleared.");
  });

  $("searchQueue").addEventListener("input", () => { currentPage = 1; renderKPIsAndQueue(); });
  $("prevPageBtn").addEventListener("click", () => { if (currentPage > 1) { currentPage--; renderKPIsAndQueue(); } });
  $("nextPageBtn").addEventListener("click", () => { currentPage++; renderKPIsAndQueue(); });

  $("saveNotesBtn").addEventListener("click", async () => {
    appState.settings.preNoteHtml = $("preNoteHtml").value.trim();
    appState.settings.postNoteHtml = $("postNoteHtml").value.trim();
    appState.settings.advanceFooterHtml = $("advanceFooterHtml").value.trim();
    appState.settings.advanceFooterEvery = Math.max(1, parseInt($("advanceFooterEvery").value, 10) || 1);
    await saveSettingsOnly();
    showBanner("ok", "Author notes saved.");
  });

  $("saveSafetyBtn").addEventListener("click", async () => {
    appState.settings.dateFormat = $("dateFormat").value;
    appState.settings.cooldownSec = Math.max(3, parseInt($("cooldownSec").value, 10) || 5);
    appState.settings.maxPerRun = Math.max(0, parseInt($("maxPerRun").value, 10) || 0);
    appState.settings.selectors = {
      ...appState.settings.selectors,
      scheduleInput: $("selSchedule").value.trim(),
      title: $("selTitle").value.trim(),
      scheduleBtn: $("selScheduleBtn").value.trim()
    };
    await saveSettingsOnly();
    showBanner("ok", "Safety & selector settings saved.");
  });

  $("clearLedgerBtn").addEventListener("click", async () => {
    appState.ledger = {};
    await chrome.storage.local.set({ [KEYS.ledger]: {} });
    showBanner("ok", "Duplicate ledger cleared.");
  });

  $("scanTabBtn").addEventListener("click", async () => {
    const res = await chrome.runtime.sendMessage({ type: "SCAN_ACTIVE_TAB" });
    const box = $("scanResults");
    if (!res || !res.ok || !res.scan) {
      box.innerHTML = `<div class="err-box">${escapeHtml((res && res.error) || "Scan failed.")}</div>`;
      return;
    }
    const sc = res.scan;
    lastScanResult = sc;
    const rows = [
      ["Title Input", sc.fields.title],
      ["Content Editor", sc.fields.content],
      ["Scheduled Release", sc.fields.scheduleInput],
      ["Schedule / Save & Schedule Btn", sc.fields.scheduleBtn],
      ["Save Draft Btn", sc.fields.draftBtn],
      ["Publish Btn (Blocked in Schedule Mode)", sc.fields.publishBtn]
    ];
    box.innerHTML = rows.map(([label, info]) => `
      <div class="scan-row">
        <div>
          <div><b>${label}</b></div>
          <div class="muted">${info ? escapeHtml(info.selector) : "Not found"}</div>
        </div>
        <span class="badge ${info ? "ok" : "err"}">${info ? "Found" : "Missing"}</span>
      </div>
    `).join("") + `<div class="muted" style="margin-top:6px;">TinyMCE IDs: ${escapeHtml((sc.tinymceIds || []).join(", ") || "none")}</div>`;

    const ctrlBox = $("detectedControls");
    $("controlsCard").style.display = "block";
    ctrlBox.innerHTML = "";
    for (const c of sc.controls || []) {
      const r = document.createElement("div");
      r.className = "scan-row";
      r.innerHTML = `<div style="min-width:0; flex:1; overflow:hidden; text-overflow:ellipsis;"><code>${escapeHtml(c.selector)}</code> <span class="muted">${escapeHtml(c.placeholder || c.text)}</span></div>`;
      const hi = document.createElement("button");
      hi.className = "small";
      hi.textContent = "Highlight";
      hi.onclick = () => chrome.runtime.sendMessage({ type: "HIGHLIGHT_SELECTOR", selector: c.selector });
      const useSel = document.createElement("button");
      useSel.className = "small";
      useSel.textContent = "Use as Sched";
      useSel.onclick = async () => {
        $("selSchedule").value = c.selector;
        appState.settings.selectors.scheduleInput = c.selector;
        await saveSettingsOnly();
        showBanner("ok", `Bound Scheduled Release to ${c.selector}`);
      };
      r.appendChild(hi);
      r.appendChild(useSel);
      ctrlBox.appendChild(r);
    }
  });


  $("copyDebugBtn").addEventListener("click", async () => {
    if (!lastScanResult) {
      const res = await chrome.runtime.sendMessage({ type: "SCAN_ACTIVE_TAB" });
      if (!res || !res.ok || !res.scan) {
        showBanner("err", (res && res.error) || "Open your Royal Road Add New Chapter tab first, then click Copy Debug JSON.");
        return;
      }
      lastScanResult = res.scan;
    }
    const text = JSON.stringify(lastScanResult, null, 2);
    try {
      await navigator.clipboard.writeText(text);
    } catch (_) {
      const ta = document.createElement("textarea");
      ta.value = text;
      document.body.appendChild(ta);
      ta.select();
      document.execCommand("copy");
      ta.remove();
    }
    showBanner("ok", "Copied Royal Road DOM debug JSON to clipboard! Paste it in chat if any field needs tuning.");
  });

  // Live refresh ONLY chapters + run state (NEVER overwrites user inputs!)
  chrome.runtime.onMessage.addListener((msg) => {
    if (msg && msg.type === "LIVE_UPDATE") {
      loadState(false);
    }
  });
}

init();
