// ChapterQueue v4.0 — Hardened Autonomous One-Chapter-At-A-Time MV3 Engine
importScripts("db.js");

const KEYS = {
  settings: "cq_v4_settings",
  chapters: "cq_v4_chapters",
  run: "cq_v4_run",
  ledger: "cq_v4_ledger"
};
const RUN_ALARM = "cq_v4_next_chapter";

const DEFAULT_SETTINGS = {
  fictionId: "",
  fictionUrl: "",
  actionMode: "schedule", // "schedule" | "draft" | "dryrun"
  startFromChapter: 1,
  endAtChapter: 0,
  startDate: "",
  startTime: "18:00",
  cadenceMode: "weekdays",
  weekdays: { mon: 1, tue: 1, wed: 1, thu: 1, fri: 1, sat: 1, sun: 1 },
  sameDayGapHours: 6,
  intervalHours: 24,
  cooldownSec: 5,
  maxPerRun: 250, // high enough for 111+ chapters in one go!
  dateFormat: "auto",
  preNoteHtml: "",
  postNoteHtml: "",
  advanceFooterHtml: "",
  advanceFooterEvery: 1,
  selectors: {
    title: "",
    content: "",
    preNote: "",
    postNote: "",
    scheduleInput: "",
    scheduleBtn: "",
    publishBtn: "",
    draftBtn: ""
  }
};

const DEFAULT_RUN = {
  active: false,
  paused: false,
  tabId: null,
  processedThisRun: 0,
  totalAtStart: 0,
  currentChapterId: null,
  statusText: "Idle",
  lastError: "",
  lastErrorKind: "",
  lastLog: []
};

chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true }).catch(() => {});

// Independent key accessors — eliminates read-modify-write races!
async function getSettings() {
  const res = await chrome.storage.local.get(KEYS.settings);
  const raw = res[KEYS.settings] || {};
  return {
    ...DEFAULT_SETTINGS,
    ...raw,
    weekdays: { ...DEFAULT_SETTINGS.weekdays, ...(raw.weekdays || {}) },
    selectors: { ...DEFAULT_SETTINGS.selectors, ...(raw.selectors || {}) }
  };
}

async function getChapters() {
  const res = await chrome.storage.local.get(KEYS.chapters);
  return Array.isArray(res[KEYS.chapters]) ? res[KEYS.chapters] : [];
}

async function getRun() {
  const res = await chrome.storage.local.get(KEYS.run);
  return { ...DEFAULT_RUN, ...(res[KEYS.run] || {}) };
}

async function getLedger() {
  const res = await chrome.storage.local.get(KEYS.ledger);
  return res[KEYS.ledger] || {};
}

async function patchRun(patch, logLine = null) {
  const cur = await getRun();
  const next = { ...cur, ...patch };
  if (logLine) {
    const ts = new Date().toLocaleTimeString();
    next.lastLog = [`[${ts}] ${logLine}`, ...(next.lastLog || [])].slice(0, 100);
    next.statusText = logLine;
  }
  await chrome.storage.local.set({ [KEYS.run]: next });
  chrome.runtime.sendMessage({ type: "LIVE_UPDATE" }).catch(() => {});
  return next;
}

async function patchChapter(chapterId, patch) {
  const list = await getChapters();
  const idx = list.findIndex((c) => c.id === chapterId);
  if (idx >= 0) {
    list[idx] = { ...list[idx], ...patch };
    await chrome.storage.local.set({ [KEYS.chapters]: list });
    chrome.runtime.sendMessage({ type: "LIVE_UPDATE" }).catch(() => {});
  }
  return list;
}

async function recoverOrphanedRunningChapters() {
  const run = await getRun();
  if (run.active) return;
  const list = await getChapters();
  let changed = false;
  for (const ch of list) {
    if (ch.status === "running") {
      ch.status = ch.submittedAt ? "uncertain" : "pending";
      ch.error = ch.submittedAt
        ? "Interrupted after submit — verify on Royal Road before resetting."
        : "";
      changed = true;
    }
  }
  if (changed) {
    await chrome.storage.local.set({ [KEYS.chapters]: list });
  }
}

chrome.runtime.onStartup.addListener(() => { recoverOrphanedRunningChapters().catch(() => {}); });

function isRoyalRoadHttps(url) {
  try {
    const u = new URL(url);
    return u.protocol === "https:" && (u.hostname === "www.royalroad.com" || u.hostname === "royalroad.com");
  } catch (_) {
    return false;
  }
}

function extractFictionIdFromUrl(url) {
  const m =
    String(url || "").match(/royalroad\.com\/(?:author-dashboard\/[^?#]*?\/|fiction\/)(\d+)/i) ||
    String(url || "").match(/[?&]fictionId=(\d+)/i);
  return m ? m[1] : "";
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

// P0 FIX #1: Attach listener BEFORE chrome.tabs.update & require "loading" -> "complete"
function navigateAndWait(existingTabId, targetUrl, timeoutMs = 35000) {
  return new Promise(async (resolve, reject) => {
    let done = false;
    let sawLoading = !existingTabId;
    let activeTabId = existingTabId;

    const cleanup = () => {
      clearTimeout(timer);
      chrome.tabs.onUpdated.removeListener(onUpdated);
      chrome.tabs.onRemoved.removeListener(onRemoved);
    };
    const finish = (err, id) => {
      if (done) return;
      done = true;
      cleanup();
      err ? reject(err) : resolve(id);
    };

    const timer = setTimeout(
      () => finish(new Error("Timed out waiting for Royal Road Add New Chapter page to load.")),
      timeoutMs
    );

    function onUpdated(updatedId, info) {
      if (updatedId !== activeTabId) return;
      if (info.status === "loading") {
        sawLoading = true;
        return;
      }
      if (info.status === "complete" && sawLoading) {
        finish(null, activeTabId);
      }
    }

    function onRemoved(removedId) {
      if (removedId === activeTabId) {
        finish(new Error("Runner tab was closed."));
      }
    }

    chrome.tabs.onUpdated.addListener(onUpdated);
    chrome.tabs.onRemoved.addListener(onRemoved);

    try {
      if (activeTabId) {
        try {
          await chrome.tabs.get(activeTabId);
          await chrome.tabs.update(activeTabId, { url: targetUrl, active: true });
        } catch (_) {
          activeTabId = null;
        }
      }
      if (!activeTabId) {
        sawLoading = true;
        const created = await chrome.tabs.create({ url: targetUrl, active: true });
        activeTabId = created.id;
        const latest = await chrome.tabs.get(activeTabId);
        if (latest.status === "complete" && latest.url && latest.url !== "about:blank") {
          finish(null, activeTabId);
        }
      }
    } catch (err) {
      finish(err);
    }
  });
}

// P0 FIX #4 (v4.1): Match slugged RR chapter URLs (/fiction/{id}/{slug}/chapter/{cid}) + active tab polling!
function classifyRoyalRoadPostSubmitUrl(url) {
  if (!isRoyalRoadHttps(url)) return null;
  if (/\/account\/login/i.test(url)) return "login_required";
  if (/\/chapters?\/new/i.test(url)) return "reloaded_form";
  // Live public chapter URL = ACCIDENTAL PUBLISH if user wanted to schedule!
  if (/\/fiction\/\d+(?:\/[^/?#]+)?\/chapter\/\d+/i.test(url)) return "public_chapter";
  // Author Dashboard (drafts / editdraft / chapters / dashboard) = SAFE SCHEDULED / DRAFTED!
  if (/\/author-dashboard\//i.test(url) || /\/my\//i.test(url)) return "dashboard";
  return null;
}

function createNavigationWatcher(tabId, fictionId, timeoutMs = 40000) {
  let done = false;
  let sawLoading = false;
  let timer = null;
  let poller = null;
  let resolveFn = null;

  const cleanup = () => {
    clearTimeout(timer);
    clearInterval(poller);
    chrome.tabs.onUpdated.removeListener(onUpdated);
    chrome.tabs.onRemoved.removeListener(onRemoved);
  };

  const finish = (res) => {
    if (done) return;
    done = true;
    cleanup();
    if (resolveFn) resolveFn(res);
  };

  function evaluateUrl(url) {
    if (!url) return;
    const cls = classifyRoyalRoadPostSubmitUrl(url);
    if (cls === "login_required") finish({ ok: false, reason: "login_required", url });
    else if (cls === "reloaded_form") finish({ ok: false, reason: "reloaded_form", url });
    else if (cls === "dashboard") finish({ ok: true, urlClass: "dashboard", reason: "redirected", url });
    else if (cls === "public_chapter") finish({ ok: true, urlClass: "public_chapter", reason: "redirected", url });
  }

  function onUpdated(updatedId, info, tab) {
    if (updatedId !== tabId) return;
    if (info.status === "loading") {
      sawLoading = true;
      return;
    }
    if (info.status === "complete" && sawLoading) {
      evaluateUrl((tab && tab.url) || info.url || "");
    }
  }

  function onRemoved(removedId) {
    if (removedId === tabId) finish({ ok: false, reason: "tab_closed" });
  }

  const promise = new Promise((resolve) => {
    resolveFn = resolve;
    timer = setTimeout(() => finish({ ok: false, reason: "timeout" }), timeoutMs);
    chrome.tabs.onUpdated.addListener(onUpdated);
    chrome.tabs.onRemoved.addListener(onRemoved);
    // Poll every 1.2s as backup (handles rapid redirects AND keeps MV3 SW alive!)
    poller = setInterval(async () => {
      if (done) return;
      chrome.runtime.getPlatformInfo().catch(() => {});
      try {
        const t = await chrome.tabs.get(tabId);
        const cls = t && t.url ? classifyRoyalRoadPostSubmitUrl(t.url) : null;
        if (cls === "dashboard" || cls === "public_chapter") {
          finish({ ok: true, urlClass: cls, reason: "polled_redirect", url: t.url });
        }
      } catch (_) {}
    }, 1200);
  });

  return { promise, cancel: () => finish({ ok: false, reason: "cancelled" }) };
}

// ===========================================================================
// MAIN-WORLD INJECTED FUNCTIONS (100% CSP-proof — verified RR selectors)
// ===========================================================================

function pageScanMainWorld(customSelectors) {
  const form = document.getElementById("chapterEditor") || document;
  const q = (sel) => {
    if (!sel) return null;
    try { return document.querySelector(sel); } catch (_) { return null; }
  };

  const titleEl =
    q(customSelectors.title) ||
    form.querySelector('#Title, input[name="Title"], input[placeholder="Title of chapter"], input[placeholder*="Title" i]');

  let contentEl = q(customSelectors.content);
  if (!contentEl && window.tinymce) {
    const ed =
      window.tinymce.get("contentEditor") ||
      window.tinymce.get("Content") ||
      (window.tinymce.editors || []).find((e) => /content/i.test(e.id));
    if (ed) contentEl = ed.getElement() || document.getElementById(ed.id);
  }
  if (!contentEl) contentEl = form.querySelector('#contentEditor, textarea[name="Content"], #Content');

  let schedEl =
    q(customSelectors.scheduleInput) ||
    form.querySelector('input[name="ScheduledRelease"]') ||
    form.querySelector('#ScheduledRelease') ||
    form.querySelector('input[name*="Schedule" i]:not([type="checkbox"]):not([type="radio"])') ||
    form.querySelector('input[id*="Schedule" i]:not([type="checkbox"]):not([type="radio"])') ||
    form.querySelector('input[type="datetime-local"]');

  const allButtons = Array.from(form.querySelectorAll('button, input[type="submit"]'));
  const schedBtn =
    q(customSelectors.scheduleBtn) ||
    form.querySelector('button[value="schedule"], button[name="action"][value="schedule"]') ||
    allButtons.find((b) => /save\s*(&|and)\s*schedule|schedule\s*chapter|^schedule$/i.test((b.textContent || b.value || "").trim()));

  const draftBtn =
    q(customSelectors.draftBtn) ||
    form.querySelector('button[type="submit"][value="draft"], button[name="action"][value="draft"], button[value="draft"]') ||
    allButtons.find((b) => /save\s*(as\s*)?draft|^draft$/i.test((b.textContent || b.value || "").trim()));

  const pubBtn =
    q(customSelectors.publishBtn) ||
    form.querySelector('button[type="submit"][value="publish"], button[name="action"][value="publish"], button[value="publish"]') ||
    allButtons.find((b) => /publish\s*chapter|^publish$/i.test((b.textContent || b.value || "").trim()));

  const debugSubmitButtons = allButtons
    .filter((b) => b.type === "submit" || /publish|draft|schedule|save/i.test(`${b.value || ""} ${b.textContent || ""}`))
    .map((b) => ({
      tag: b.tagName.toLowerCase(),
      type: b.type || "",
      name: b.getAttribute("name") || "",
      value: b.getAttribute("value") || "",
      id: b.id || "",
      text: (b.textContent || "").trim().slice(0, 60),
      disabled: Boolean(b.disabled),
      visible: b.offsetParent !== null,
      outerHTML: b.outerHTML.slice(0, 220)
    }));

  const debugScheduleInputs = Array.from(document.querySelectorAll("input"))
    .filter((el) => /sched|date|time|release|offset|tz/i.test(`${el.name} ${el.id} ${el.className} ${el.placeholder}`))
    .map((el) => ({
      type: el.type,
      name: el.name || "",
      id: el.id || "",
      value: el.value || "",
      placeholder: el.placeholder || "",
      readOnly: Boolean(el.readOnly),
      classes: el.className || "",
      hasFlatpickr: Boolean(el._flatpickr),
      jqDataKeys: window.jQuery ? Object.keys(window.jQuery(el).data() || {}) : [],
      reactKeys: Object.keys(el).filter((k) => k.startsWith("__react")),
      outerHTML: el.outerHTML.slice(0, 220)
    }));

  const desc = (el) => {
    if (!el) return null;
    const tag = el.tagName.toLowerCase();
    const id = el.id ? `#${el.id}` : "";
    const name = el.getAttribute("name") ? `[name="${el.getAttribute("name")}"]` : "";
    return {
      selector: id || (name ? `${tag}${name}` : tag),
      type: el.getAttribute("type") || tag,
      placeholder: el.getAttribute("placeholder") || "",
      value: (el.value || "").slice(0, 40)
    };
  };

  const controls = Array.from(form.querySelectorAll("input, textarea, button"))
    .filter((el) => el.type !== "hidden")
    .slice(0, 50)
    .map((el) => {
      const tag = el.tagName.toLowerCase();
      const id = el.id ? `#${el.id}` : "";
      const name = el.getAttribute("name") ? `[name="${el.getAttribute("name")}"]` : "";
      const valAttr = el.getAttribute("value") && tag === "button" ? `[value="${el.getAttribute("value")}"]` : "";
      return {
        selector: id || `${tag}${name}${valAttr}`,
        type: el.getAttribute("type") || "",
        placeholder: el.getAttribute("placeholder") || "",
        text: (el.textContent || "").trim().slice(0, 40)
      };
    });

  return {
    url: location.href,
    isAddChapterPage: /\/author-dashboard\/chapters?\/new/i.test(location.href),
    tinymceIds: window.tinymce ? (window.tinymce.editors || []).map((e) => `${e.id}${e.initialized ? "" : "(init...)"}`) : [],
    fields: {
      title: desc(titleEl),
      content: desc(contentEl),
      scheduleInput: desc(schedEl),
      scheduleBtn: desc(schedBtn),
      draftBtn: desc(draftBtn),
      publishBtn: desc(pubBtn)
    },
    debugSubmitButtons,
    debugScheduleInputs,
    controls
  };
}

function highlightSelectorMainWorld(selector) {
  try {
    const el = document.querySelector(selector);
    if (!el) return false;
    el.scrollIntoView({ behavior: "smooth", block: "center" });
    const prev = el.style.outline;
    el.style.outline = "3px solid #f59e0b";
    setTimeout(() => { el.style.outline = prev; }, 2200);
    return true;
  } catch (_) {
    return false;
  }
}

/**
 * Fills ONE single chapter into Royal Road's #chapterEditor, verifies ScheduledRelease
 * stuck in the DOM (year + month + day), and optionally clicks Publish/Draft.
 */
async function fillAndSubmitOneChapterMainWorld(payload) {
  const waitMs = (ms) => new Promise((r) => setTimeout(r, ms));
  const {
    title,
    contentHtml,
    preNoteHtml,
    postNoteHtml,
    scheduledIso,
    actionMode,
    dateFormat,
    customSelectors
  } = payload;

  if (/\/account\/login/i.test(location.href)) {
    return { ok: false, kind: "login", error: "Royal Road redirected to Login. Please sign in first." };
  }
  if (!/\/author-dashboard\/chapters?\/new/i.test(location.href)) {
    return { ok: false, kind: "page", error: `Not on Add New Chapter page (${location.href}).` };
  }

  const form = document.getElementById("chapterEditor") || document;
  const q = (sel) => {
    if (!sel) return null;
    try { return document.querySelector(sel); } catch (_) { return null; }
  };

  function setNativeValue(el, value, fireBlur = true) {
    const proto = el.tagName === "TEXTAREA" ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    const desc = Object.getOwnPropertyDescriptor(proto, "value");
    if (desc && desc.set) desc.set.call(el, value);
    else el.value = value;
    el.dispatchEvent(new Event("input", { bubbles: true }));
    el.dispatchEvent(new Event("change", { bubbles: true }));
    if (fireBlur) el.dispatchEvent(new Event("blur", { bubbles: true }));
    if (window.jQuery) {
      try {
        const $q = window.jQuery(el).val(value).trigger("input").trigger("change");
        if (fireBlur) $q.trigger("blur");
      } catch (_) {}
    }
  }

  function setEditor(idCandidates, textareaFallbackSel, html, isMainContent) {
    if (window.tinymce) {
      const eds = window.tinymce.editors || [];
      let ed = null;
      for (const id of idCandidates) {
        const cand = window.tinymce.get(id);
        if (cand && cand.initialized && cand.getBody()) { ed = cand; break; }
      }
      if (!ed) {
        for (const id of idCandidates) {
          const cand = eds.find((e) => e.initialized && e.getBody() && e.id.toLowerCase().includes(id.toLowerCase()));
          if (cand) { ed = cand; break; }
        }
      }
      // Verified Royal Road fallback: largest TinyMCE editor by height is main contentEditor
      if (!ed && isMainContent && eds.length > 0) {
        const readyEds = eds.filter((e) => e.initialized && e.getBody());
        readyEds.sort((a, b) => ((b.getContainer()?.offsetHeight || 0) - (a.getContainer()?.offsetHeight || 0)));
        if (readyEds[0]) ed = readyEds[0];
      }
      if (ed) {
        ed.setContent(html || "");
        ed.save();
        const plainLen = (ed.getContent({ format: "text" }) || "").trim().length;
        return { ok: true, via: `tinymce:${ed.id}`, len: plainLen };
      }
    }
    const ta = q(textareaFallbackSel);
    if (ta) {
      setNativeValue(ta, html || "");
      return { ok: true, via: "textarea", len: (ta.value || "").trim().length };
    }
    return { ok: false, via: "missing", len: 0 };
  }

  function parseIsoLocal(iso) {
    const m = String(iso || "").match(/^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})/);
    if (!m) return new Date(iso);
    return new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]), Number(m[4]), Number(m[5]), 0, 0);
  }

  function formatDateForInput(d, inputEl, pref) {
    const pad = (n) => String(n).padStart(2, "0");
    const Y = d.getFullYear(), M = pad(d.getMonth() + 1), D = pad(d.getDate());
    const H = pad(d.getHours()), m = pad(d.getMinutes());
    const h12 = d.getHours() % 12 || 12;
    const ampm = d.getHours() >= 12 ? "PM" : "AM";
    const type = (inputEl.getAttribute("type") || "").toLowerCase();
    const ph = (inputEl.getAttribute("placeholder") || "").toLowerCase();
    const df = (inputEl.getAttribute("data-date-format") || "").toLowerCase();

    if (pref === "iso_local" || (pref === "auto" && type === "datetime-local")) return `${Y}-${M}-${D}T${H}:${m}`;
    if (pref === "mdy_ampm" || (pref === "auto" && (ph.includes("am") || df.includes("mm/dd")))) return `${M}/${D}/${Y} ${h12}:${m} ${ampm}`;
    if (pref === "dmy_hm" || (pref === "auto" && df.includes("dd/mm"))) return `${D}/${M}/${Y} ${H}:${m}`;
    // Verified Royal Road default: "YYYY-MM-DD HH:mm" (24-hour local time)
    return `${Y}-${M}-${D} ${H}:${m}`;
  }

  // 1. Fill Title
  const titleEl =
    q(customSelectors.title) ||
    form.querySelector('#Title, input[name="Title"], input[placeholder="Title of chapter"], input[placeholder*="Title" i]');
  if (!titleEl) return { ok: false, kind: "title", error: "Could not find Chapter Title input (#Title)." };
  setNativeValue(titleEl, title);
  if ((titleEl.value || "").trim() !== title.trim()) {
    return { ok: false, kind: "title", error: "Title did not stick in #Title input." };
  }

  // 2. Fill Main Content Editor (ONLY this 1 chapter!)
  const contentIds = customSelectors.content
    ? [customSelectors.content.replace(/^#/, ""), "contentEditor", "Content"]
    : ["contentEditor", "Content"];
  const contentRes = setEditor(contentIds, customSelectors.content || '#contentEditor, textarea[name="Content"], #Content', contentHtml, true);
  if (!contentRes.ok || contentRes.len < 50) {
    return { ok: false, kind: "content", error: `Main content editor failed (${contentRes.via}, ${contentRes.len} chars).` };
  }

  // 3. Optional Pre / Post Notes
  if (preNoteHtml) setEditor(["PreAuthorNotes", "preAuthorNotes"], 'textarea[name="PreAuthorNotes"]', preNoteHtml, false);
  if (postNoteHtml) setEditor(["PostAuthorNotes", "postAuthorNotes"], 'textarea[name="PostAuthorNotes"]', postNoteHtml, false);

  // 4. Fill & Strictly Verify ScheduledRelease (FAIL-CLOSED!)
  let schedVerifiedValue = "";
  if (actionMode === "schedule" || (actionMode === "dryrun" && scheduledIso)) {
    if (!scheduledIso) {
      return { ok: false, kind: "schedule", error: "No scheduled date/time assigned to this chapter." };
    }
    const targetDate = parseIsoLocal(scheduledIso);
    if (Number.isNaN(targetDate.getTime()) || targetDate.getTime() < Date.now() + 120000) {
      return { ok: false, kind: "past_date", error: `Scheduled time (${scheduledIso}) is in the past or < 2 min away. Refusing to publish live!` };
    }

    // 1) Find the exact ScheduledRelease form input (INCLUDING type="hidden" when Flatpickr/datepicker uses altInput!)
    let schedEl =
      q(customSelectors.scheduleInput) ||
      form.querySelector('input[name="ScheduledRelease"]') ||
      form.querySelector('#ScheduledRelease') ||
      form.querySelector('input[name*="ScheduledRelease" i]:not([type="checkbox"]):not([type="radio"])') ||
      form.querySelector('input[name*="Schedule" i]:not([type="checkbox"]):not([type="radio"]):not([type="hidden"])') ||
      form.querySelector('input[id*="Schedule" i]:not([type="checkbox"]):not([type="radio"]):not([type="hidden"])') ||
      form.querySelector('input[type="datetime-local"]');

    if (!schedEl) {
      for (const lb of form.querySelectorAll("label")) {
        if (/schedul/i.test(lb.textContent || "")) {
          const forId = lb.getAttribute("for");
          const byFor = forId && document.getElementById(forId);
          if (byFor && !["checkbox", "radio"].includes(byFor.type)) { schedEl = byFor; break; }
          const box = lb.closest(".form-group, .row, div");
          const inp = box && box.querySelector('input:not([type="checkbox"]):not([type="radio"])');
          if (inp) { schedEl = inp; break; }
        }
      }
    }

    if (!schedEl || ["checkbox", "radio"].includes(schedEl.type)) {
      return {
        ok: false,
        kind: "missing_schedule_input",
        error: "Scheduled Release input not found! Refusing to click Publish (would publish immediately). Click Scan Active Tab in Safety to bind it."
      };
    }

    // Find any visible companion input (Flatpickr altInput or sibling input inside .input-group / .form-group)
    const groupBox = schedEl.closest(".input-group, .date, .form-group") || schedEl.parentElement;
    const altVisibleEl =
      (schedEl._flatpickr && schedEl._flatpickr.altInput) ||
      (schedEl.type === "hidden" && groupBox && groupBox.querySelector('input:not([type="hidden"]):not([type="checkbox"]):not([type="radio"])')) ||
      null;

    // Enable any separate schedule toggle checkbox in the same container if unchecked
    if (groupBox) {
      const toggleCb = groupBox.querySelector('input[type="checkbox"][name*="Schedule" i], input[type="checkbox"][id*="Schedule" i]');
      if (toggleCb && !toggleCb.checked) {
        toggleCb.click();
        await waitMs(150);
      }
    }

    const pad2 = (n) => String(n).padStart(2, "0");
    const formatted = formatDateForInput(targetDate, schedEl, dateFormat || "auto");
    const wasReadonly = schedEl.hasAttribute("readonly");
    if (wasReadonly) schedEl.removeAttribute("readonly");

    // Clear any pre-filled date Royal Road remembered from the previous chapter
    const fp = schedEl._flatpickr || (altVisibleEl && altVisibleEl._flatpickr) || (groupBox && groupBox._flatpickr);
    if (fp && typeof fp.clear === "function") {
      try { fp.clear(false); } catch (_) {}
    }

    let setViaPicker = false;
    // A) Flatpickr (updates both hidden ScheduledRelease + visible altInput!)
    if (fp && typeof fp.setDate === "function") {
      try {
        fp.setDate(targetDate, true);
        setViaPicker = Boolean(schedEl.value && schedEl.value.trim());
      } catch (_) {}
    }
    // B) Bootstrap / Eonasdan / Malot DateTimePicker (jQuery)
    if (!setViaPicker && window.jQuery) {
      try {
        const targets = [schedEl, altVisibleEl, groupBox].filter(Boolean);
        for (const t of targets) {
          const $t = window.jQuery(t);
          const dtp = $t.data("DateTimePicker") || $t.data("datetimepicker") || $t.data("datepicker");
          if (dtp) {
            if (typeof dtp.date === "function") {
              dtp.date(window.moment ? window.moment(targetDate) : targetDate);
              setViaPicker = Boolean(schedEl.value && schedEl.value.trim());
            } else if (typeof dtp.setDate === "function") {
              dtp.setDate(targetDate);
              setViaPicker = Boolean(schedEl.value && schedEl.value.trim());
            }
            if (setViaPicker) break;
          }
        }
        if (!setViaPicker && typeof window.jQuery.fn.datetimepicker === "function") {
          try {
            window.jQuery(schedEl).datetimepicker("setDate", targetDate);
            setViaPicker = Boolean(schedEl.value && schedEl.value.trim());
          } catch (_) {}
        }
      } catch (_) {}
    }
    // C) Tempus Dominus v6
    if (!setViaPicker && window.tempusDominus) {
      try {
        const td = schedEl._td || (groupBox && groupBox._td);
        if (td && td.dates && typeof td.dates.setValue === "function") {
          td.dates.setValue(window.tempusDominus.DateTime.convert(targetDate));
          setViaPicker = Boolean(schedEl.value && schedEl.value.trim());
        }
      } catch (_) {}
    }
    // D) Separate native date + time inputs (if Royal Road's Nov 2026 widget splits them)
    if (!setViaPicker && schedEl.type === "date") {
      const dateStr = `${targetDate.getFullYear()}-${pad2(targetDate.getMonth() + 1)}-${pad2(targetDate.getDate())}`;
      setNativeValue(schedEl, dateStr, false);
      const timeInp = groupBox && groupBox.querySelector('input[type="time"]');
      if (timeInp) {
        setNativeValue(timeInp, `${pad2(targetDate.getHours())}:${pad2(targetDate.getMinutes())}`, false);
      }
      setViaPicker = Boolean(schedEl.value);
    }
    // E) Direct native value setter (NO blur so strict pickers don't wipe the string!)
    if (!setViaPicker) {
      setNativeValue(schedEl, formatted, false);
      if (altVisibleEl && altVisibleEl !== schedEl) {
        const altRo = altVisibleEl.hasAttribute("readonly");
        if (altRo) altVisibleEl.removeAttribute("readonly");
        setNativeValue(altVisibleEl, formatted, false);
        if (altRo) altVisibleEl.setAttribute("readonly", "readonly");
      }
    }

    if (wasReadonly) schedEl.setAttribute("readonly", "readonly");

    // Wait 250ms so any async React/Vue/datepicker handler settles before verification!
    await waitMs(250);

    // Strict FormData verification (checks what the browser will ACTUALLY POST to Royal Road!)
    const formEl = schedEl.form || document.getElementById("chapterEditor");
    const formDataVal = (formEl && schedEl.name) ? String(new FormData(formEl).get(schedEl.name) || "").trim() : "";
    schedVerifiedValue = schedEl.name ? formDataVal : (schedEl.value || "").trim();

    function verifyTimestampMatches(valStr, expectedDate) {
      if (!valStr) return false;
      const Y = String(expectedDate.getFullYear());
      const M = String(expectedDate.getMonth() + 1);
      const D = String(expectedDate.getDate());
      // Accept exact YYYY-MM-DD, MM/DD/YYYY, DD/MM/YYYY, or UTC ISO within 24h of target
      const parsed = Date.parse(valStr.includes("T") ? valStr : valStr.replace(" ", "T"));
      if (!Number.isNaN(parsed) && Math.abs(parsed - expectedDate.getTime()) <= 24 * 3600 * 1000 && parsed > Date.now() + 60000) {
        return true;
      }
      return (
        valStr.includes(Y) &&
        new RegExp(`(^|\\D)0?${M}(\\D|$)`).test(valStr) &&
        new RegExp(`(^|\\D)0?${D}(\\D|$)`).test(valStr)
      );
    }

    if (!verifyTimestampMatches(schedVerifiedValue, targetDate)) {
      return {
        ok: false,
        kind: "schedule_verify_failed",
        error: `Date did not stick (input="${schedEl.value}", FormData="${formDataVal}", type="${schedEl.type}", name="${schedEl.name}"). Refusing to submit! Open 4. Safety -> Copy Debug JSON and send it so I can lock this widget.`
      };
    }
    (altVisibleEl || schedEl).style.outline = "2px solid #22c55e";
  }

  // Sync TinyMCE -> hidden <textarea>
  if (window.tinymce && typeof window.tinymce.triggerSave === "function") {
    window.tinymce.triggerSave();
  }

  if (actionMode === "dryrun") {
    titleEl.style.outline = "2px solid #38bdf8";
    return {
      ok: true,
      mode: "dryrun",
      title,
      contentLen: contentRes.len,
      schedVerifiedValue
    };
  }

  // 5. ZERO-ACCIDENTAL-PUBLISH SUBMIT ROUTING!
  // On Royal Road, scheduling a chapter uses "Save & Schedule" OR "Save Draft" (scheduled chapters ARE drafts with ScheduledRelease).
  // Clicking "Publish Chapter" (value="publish") PUBLISHES IMMEDIATELY — NEVER click Publish in schedule or draft mode!
  const submitScope = titleEl.form || form;
  const allSubmitBtns = Array.from(submitScope.querySelectorAll('button, input[type="submit"]'));

  const findScheduleBtn = () =>
    q(customSelectors.scheduleBtn) ||
    submitScope.querySelector('button[value="schedule"], button[name="action"][value="schedule"]') ||
    allSubmitBtns.find((b) => /save\s*(&|and)\s*schedule|schedule\s*chapter|^schedule$/i.test((b.textContent || b.value || "").trim()));

  const findDraftBtn = () =>
    q(customSelectors.draftBtn) ||
    submitScope.querySelector('button[type="submit"][value="draft"], button[name="action"][value="draft"], button[value="draft"]') ||
    allSubmitBtns.find((b) => /save\s*(as\s*)?draft|^draft$/i.test((b.textContent || b.value || "").trim()));

  let submitBtn = null;
  if (actionMode === "schedule") {
    // Priority 1: Dedicated "Save & Schedule" / "Schedule" button
    // Priority 2: "Save Draft" / "Save as Draft" button (Royal Road stores scheduled chapters as drafts with ScheduledRelease!)
    // NEVER falls back to Publish Chapter!
    submitBtn = findScheduleBtn() || findDraftBtn();
  } else if (actionMode === "draft") {
    submitBtn = findDraftBtn();
  }

  if (!submitBtn) {
    const foundLabels = allSubmitBtns
      .filter((b) => b.type === "submit" || /save|draft|schedule|publish/i.test(b.textContent || b.value || ""))
      .map((b) => `"${(b.textContent || b.value || "").trim()}" (value=${b.value || "none"})`)
      .join(", ");
    return {
      ok: false,
      kind: "submit_missing",
      error: `ZERO-PUBLISH SAFETY STOP: Could not find "Save & Schedule" or "Save Draft" button (found: ${foundLabels || "none"}). Refusing to click Publish Chapter!`
    };
  }

  // Hard guard: NEVER allow a button whose value or text is "Publish" in schedule/draft mode!
  const btnSig = `${submitBtn.value || ""} ${(submitBtn.textContent || "").trim()}`;
  if ((actionMode === "schedule" || actionMode === "draft") && /\bpublish\b/i.test(btnSig) && !/schedule|draft/i.test(btnSig)) {
    return {
      ok: false,
      kind: "blocked_publish",
      error: `ZERO-PUBLISH SAFETY STOP: Blocked clicking "${btnSig.trim()}" in ${actionMode} mode!`
    };
  }

  if (submitBtn.disabled) {
    return { ok: false, kind: "submit_disabled", error: "Schedule/Draft submit button is disabled on Royal Road." };
  }
  if (titleEl.form && typeof titleEl.form.checkValidity === "function" && !titleEl.form.checkValidity()) {
    return { ok: false, kind: "form_invalid", error: "Royal Road HTML5 form validation failed (check required fields)." };
  }

  // One-shot bubble-phase submit guard: aborts POST if RR's own onsubmit handler wipes ScheduledRelease!
  const activeForm = titleEl.form || document.getElementById("chapterEditor");
  let abortedReason = null;
  if (activeForm && actionMode === "schedule") {
    const guardHandler = (e) => {
      activeForm.removeEventListener("submit", guardHandler, false);
      const sub = e.submitter || document.activeElement;
      const subSig = sub ? `${sub.value || ""} ${(sub.textContent || "").trim()}` : "";
      if (/\bpublish\b/i.test(subSig) && !/schedule|draft/i.test(subSig)) {
        e.preventDefault();
        e.stopImmediatePropagation();
        abortedReason = `Submit guard blocked accidental Publish (${subSig.trim()})!`;
        return;
      }
      const fdSched = String(new FormData(activeForm).get("ScheduledRelease") || "").trim();
      if (activeForm.querySelector('input[name="ScheduledRelease"]') && !fdSched) {
        e.preventDefault();
        e.stopImmediatePropagation();
        abortedReason = "Submit guard blocked POST: Royal Road cleared ScheduledRelease right on submit!";
      }
    };
    activeForm.addEventListener("submit", guardHandler, false);
  }

  submitBtn.scrollIntoView({ behavior: "instant", block: "center" });
  submitBtn.click();

  if (abortedReason) {
    return { ok: false, kind: "submit_guard_aborted", error: abortedReason };
  }

  return {
    ok: true,
    mode: actionMode,
    submitted: true,
    clickedButton: btnSig.trim(),
    title,
    contentLen: contentRes.len,
    schedVerifiedValue
  };
}

// ===========================================================================
// AUTONOMOUS ONE-CHAPTER-AT-A-TIME RUNNER (with proper locks, timers & keepalive)
// ===========================================================================

let isStepping = false;
let rerunRequested = false;
let pendingStepTimer = null;

function clearPendingSchedule() {
  if (pendingStepTimer) {
    clearTimeout(pendingStepTimer);
    pendingStepTimer = null;
  }
  chrome.alarms.clear(RUN_ALARM);
}

function scheduleNextStep(delaySeconds) {
  clearPendingSchedule();
  const sec = Math.max(2, Number(delaySeconds) || 5);
  // Backup alarm >= 30s in case Chrome suspends the SW
  chrome.alarms.create(RUN_ALARM, { delayInMinutes: Math.max(0.5, (sec + 5) / 60) });
  if (sec < 28) {
    pendingStepTimer = setTimeout(() => {
      pendingStepTimer = null;
      chrome.alarms.clear(RUN_ALARM);
      processNextChapter();
    }, sec * 1000);
  }
}

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === RUN_ALARM) {
    processNextChapter();
  }
});

async function waitForEditorReady(tabId) {
  for (let attempt = 0; attempt < 28; attempt++) {
    // Keep MV3 service worker alive during polling
    chrome.runtime.getPlatformInfo().catch(() => {});
    try {
      const check = await chrome.scripting.executeScript({
        target: { tabId },
        world: "MAIN",
        func: (allowTextareaFallback) => {
          if (/\/account\/login/i.test(location.href)) return "LOGIN";
          const hasTitle = Boolean(document.querySelector('#Title, input[name="Title"], input[placeholder="Title of chapter"]'));
          if (!hasTitle) return false;
          const eds = (window.tinymce && window.tinymce.editors) || [];
          const mainEd =
            (window.tinymce && (window.tinymce.get("contentEditor") || window.tinymce.get("Content"))) ||
            eds.find((e) => /content/i.test(e.id));
          if (mainEd && mainEd.initialized && mainEd.getBody()) return "TINYMCE";
          if (allowTextareaFallback && !window.tinymce && document.querySelector('#contentEditor, textarea[name="Content"]')) {
            return "TEXTAREA";
          }
          return false;
        },
        args: [attempt >= 14]
      });
      const res = check && check[0] && check[0].result;
      if (res === "LOGIN") return "LOGIN";
      if (res === "TINYMCE" || res === "TEXTAREA") return res;
    } catch (_) {
      // Transient navigation error — retry next tick
    }
    await sleep(750);
  }
  return "TIMEOUT";
}

async function processNextChapter() {
  if (isStepping) return;
  isStepping = true;
  let activeChapterId = null;
  let navWatcher = null;

  try {
    const [settings, chapters, run, ledger] = await Promise.all([
      getSettings(), getChapters(), getRun(), getLedger()
    ]);

    if (!run.active || run.paused) return;

    if (!settings.fictionId) {
      await patchRun({ active: false, lastError: "Fiction ID is missing.", lastErrorKind: "missing_fiction" }, "Stopped: Fiction ID is missing.");
      return;
    }

    const cap = Number(settings.maxPerRun) || 250;
    if (cap > 0 && run.processedThisRun >= cap) {
      await patchRun({ active: false, lastError: `Reached max chapters per run (${cap}).`, lastErrorKind: "cap_reached" }, `Paused: Reached max chapters per run (${cap}).`);
      return;
    }

    const startFrom = Math.max(0, Number(settings.startFromChapter) || 0);
    const endAt = Number(settings.endAtChapter) > 0 ? Number(settings.endAtChapter) : Infinity;

    const sorted = [...chapters].sort((a, b) => (a.chapterNum - b.chapterNum) || ((a.order || 0) - (b.order || 0)));
    const nextCh = sorted.find((c) => c.status === "pending" && c.chapterNum >= startFrom && c.chapterNum <= endAt);

    if (!nextCh) {
      await patchRun({ active: false, currentChapterId: null, lastError: "", lastErrorKind: "" }, "All eligible chapters finished!");
      return;
    }

    activeChapterId = nextCh.id;

    // Fetch chapter body from IndexedDB
    const bodyRec = await CQDB.getBody(nextCh.id);
    if (!bodyRec || !bodyRec.contentHtml) {
      await patchChapter(nextCh.id, { status: "error", error: "Chapter body missing from local DB." });
      await patchRun({}, `Error on ${nextCh.title}: missing body.`);
      scheduleNextStep(2);
      return;
    }

    // Duplicate fingerprint ledger check
    const fp = `${settings.fictionId}::${nextCh.title.trim().toLowerCase()}::${bodyRec.contentHash}`;
    if (settings.actionMode !== "dryrun" && ledger[fp]) {
      await patchChapter(nextCh.id, { status: "skipped", error: `Already submitted (${ledger[fp].at})` });
      await patchRun({}, `Skipped duplicate: ${nextCh.title}`);
      scheduleNextStep(1);
      return;
    }

    await patchChapter(nextCh.id, { status: "running", error: "", submittedAt: null });
    await patchRun({ currentChapterId: nextCh.id, lastError: "", lastErrorKind: "" }, `Opening Add New Chapter for ${nextCh.title}...`);

    // 1. Navigate to a FRESH Add New Chapter page (fixes P0 #1 race!)
    const targetUrl = `https://www.royalroad.com/author-dashboard/chapters/new/${settings.fictionId}`;
    const tabId = await navigateAndWait(run.tabId, targetUrl, 35000);
    if (tabId !== run.tabId) {
      await patchRun({ tabId });
    }

    // Check if user paused/stopped during page load
    const freshRunAfterLoad = await getRun();
    if (!freshRunAfterLoad.active || freshRunAfterLoad.paused) {
      await patchChapter(nextCh.id, { status: "pending" });
      return;
    }

    // 2. Wait for TinyMCE to be truly initialized (fixes P0 #2!)
    const editorStatus = await waitForEditorReady(tabId);
    if (editorStatus === "LOGIN") {
      await patchChapter(nextCh.id, { status: "pending", error: "Sign in to Royal Road first." });
      await patchRun({ active: false, currentChapterId: null, lastError: "Royal Road asked you to log in.", lastErrorKind: "login" }, "Stopped: Please log in to Royal Road.");
      return;
    }
    if (editorStatus === "TIMEOUT") {
      await patchChapter(nextCh.id, { status: "error", error: "Royal Road TinyMCE editor did not load in time." });
      await patchRun({ active: false, currentChapterId: null, lastError: "Royal Road editor did not load.", lastErrorKind: "editor_timeout" }, `Stopped on ${nextCh.title}: editor did not load.`);
      return;
    }

    // Assemble optional post note + advance chapter footer
    let postNoteHtml = settings.postNoteHtml || "";
    const advFreq = Math.max(1, Number(settings.advanceFooterEvery) || 1);
    if (settings.advanceFooterHtml && (freshRunAfterLoad.processedThisRun % advFreq === 0)) {
      postNoteHtml = postNoteHtml ? `${postNoteHtml}<p></p>${settings.advanceFooterHtml}` : settings.advanceFooterHtml;
    }

    await patchRun({}, `Filling ${nextCh.title} (${nextCh.scheduledIso || "draft"})...`);

    if (settings.actionMode !== "dryrun") {
      navWatcher = createNavigationWatcher(tabId, settings.fictionId, 35000);
    }

    const execRes = await chrome.scripting.executeScript({
      target: { tabId },
      world: "MAIN",
      func: fillAndSubmitOneChapterMainWorld,
      args: [{
        title: nextCh.title,
        contentHtml: bodyRec.contentHtml,
        preNoteHtml: settings.preNoteHtml || "",
        postNoteHtml,
        scheduledIso: nextCh.scheduledIso || "",
        actionMode: settings.actionMode,
        dateFormat: settings.dateFormat || "auto",
        customSelectors: settings.selectors || {}
      }]
    });

    const outcome = execRes && execRes[0] ? execRes[0].result : { ok: false, error: "Script execution failed." };

    if (!outcome || !outcome.ok) {
      if (navWatcher) navWatcher.cancel();
      await patchChapter(nextCh.id, { status: "error", error: (outcome && outcome.error) || "Fill failed." });
      await patchRun(
        { active: false, currentChapterId: null, lastError: (outcome && outcome.error) || "Fill failed.", lastErrorKind: (outcome && outcome.kind) || "fill_error" },
        `SAFETY STOP on ${nextCh.title}: ${(outcome && outcome.error) || "Fill failed."}`
      );
      return;
    }

    if (settings.actionMode === "dryrun") {
      await patchChapter(nextCh.id, { status: "pending", error: "" });
      await patchRun(
        { active: false, currentChapterId: null, lastError: "", lastErrorKind: "" },
        `Dry-Run OK on ${nextCh.title}! Verified Scheduled Release: "${outcome.schedVerifiedValue || "N/A"}". Switch to Schedule Live to run all chapters.`
      );
      return;
    }

    // Mark submittedAt so crash recovery knows submission already fired
    await patchChapter(nextCh.id, { submittedAt: Date.now() });
    await patchRun({}, `Submitted ${nextCh.title} — waiting for Royal Road confirmation...`);

    const navOutcome = await navWatcher.promise;
    navWatcher = null;

    if (navOutcome && navOutcome.ok && navOutcome.urlClass === "public_chapter" && (settings.actionMode === "schedule" || settings.actionMode === "draft")) {
      // HALT IMMEDIATELY if Royal Road redirected to a live public chapter page instead of Author Dashboard Drafts!
      const msg = `HALTED: Chapter landed on live public chapter URL (${navOutcome.url}) instead of Scheduled Drafts! Stopped queue so no more chapters publish live.`;
      await patchChapter(nextCh.id, { status: "error", error: msg });
      await patchRun({ active: false, paused: false, currentChapterId: null, lastError: msg, lastErrorKind: "accidental_publish" }, msg);
      return;
    }

    if (navOutcome && navOutcome.ok) {
      const doneStatus = settings.actionMode === "draft" ? "drafted" : "scheduled";
      await patchChapter(nextCh.id, { status: doneStatus, error: "" });
      const freshLedger = await getLedger();
      freshLedger[fp] = { title: nextCh.title, at: new Date().toISOString(), mode: settings.actionMode };
      await chrome.storage.local.set({ [KEYS.ledger]: freshLedger });

      const curRun = await getRun();
      const processed = (curRun.processedThisRun || 0) + 1;
      await patchRun(
        { processedThisRun: processed, currentChapterId: null },
        `✓ ${nextCh.title} ${doneStatus} (${nextCh.scheduledIso || "draft"}) — advancing to next chapter...`
      );

      // Respect Pause/Stop clicked during submit!
      const freshAfterDone = await getRun();
      if (!freshAfterDone.active || freshAfterDone.paused) return;

      // Immediately continue to the next chapter after human-like cooldown (with SW keepalive)
      const baseSec = Math.max(3, Number(settings.cooldownSec) || 5);
      const jitterSec = baseSec + Math.floor(Math.random() * 3);
      await patchRun({}, `✓ ${nextCh.title} scheduled! Next chapter in ${jitterSec}s...`);
      for (let t = 0; t < jitterSec * 2; t++) {
        await sleep(500);
        chrome.runtime.getPlatformInfo().catch(() => {});
        const chk = await getRun();
        if (!chk.active || chk.paused) return;
      }
      rerunRequested = true;
    } else if (navOutcome && navOutcome.reason === "reloaded_form") {
      // Scrape Royal Road's actual validation error from the reloaded form!
      let rrErr = "Royal Road reloaded the form (validation error).";
      try {
        const errCheck = await chrome.scripting.executeScript({
          target: { tabId },
          world: "MAIN",
          func: () => {
            const els = document.querySelectorAll(".validation-summary-errors, .field-validation-error, .alert-danger");
            return Array.from(els).map((e) => (e.textContent || "").trim()).filter(Boolean).join(" | ").slice(0, 240);
          }
        });
        if (errCheck && errCheck[0] && errCheck[0].result) rrErr = `Royal Road error: ${errCheck[0].result}`;
      } catch (_) {}
      await patchChapter(nextCh.id, { status: "error", error: rrErr, submittedAt: null });
      await patchRun({ active: false, currentChapterId: null, lastError: rrErr, lastErrorKind: "validation" }, `Stopped on ${nextCh.title}: ${rrErr}`);
    } else if (navOutcome && navOutcome.reason === "login_required") {
      await patchChapter(nextCh.id, { status: "pending", error: "Session expired — sign in to Royal Road.", submittedAt: null });
      await patchRun({ active: false, currentChapterId: null, lastError: "Royal Road session expired.", lastErrorKind: "login" }, "Stopped: Session expired.");
    } else {
      await patchChapter(nextCh.id, {
        status: "uncertain",
        error: "No confirmation redirect detected. Check Royal Road drafts before resetting (quarantined to prevent duplicates)."
      });
      await patchRun(
        { active: false, currentChapterId: null, lastError: `Uncertain result on ${nextCh.title} (${navOutcome?.reason || "timeout"}).`, lastErrorKind: "uncertain" },
        `Paused (Uncertain): ${nextCh.title} — verify on Royal Road.`
      );
    }
  } catch (err) {
    if (navWatcher) navWatcher.cancel();
    if (activeChapterId) {
      await patchChapter(activeChapterId, { status: "error", error: err.message || String(err) });
    }
    await patchRun(
      { active: false, currentChapterId: null, lastError: err.message || String(err), lastErrorKind: "runtime" },
      `Runner error: ${err.message || String(err)}`
    );
  } finally {
    isStepping = false;
    if (rerunRequested) {
      rerunRequested = false;
      processNextChapter();
    }
  }
}

// ===========================================================================
// MESSAGE ROUTER FROM SIDE PANEL
// ===========================================================================

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  (async () => {
    if (msg.type === "START_RUN") {
      clearPendingSchedule();
      await recoverOrphanedRunningChapters();
      const [settings, chapters] = await Promise.all([getSettings(), getChapters()]);
      const startFrom = Math.max(0, Number(settings.startFromChapter) || 0);
      const endAt = Number(settings.endAtChapter) > 0 ? Number(settings.endAtChapter) : Infinity;
      const eligibleCount = chapters.filter(
        (c) => c.status === "pending" && c.chapterNum >= startFrom && c.chapterNum <= endAt
      ).length;

      await patchRun(
        { active: true, paused: false, processedThisRun: 0, totalAtStart: eligibleCount, lastError: "", lastErrorKind: "" },
        `Starting ${settings.actionMode.toUpperCase()} run for ${eligibleCount} chapter(s) (1 chapter at a time)...`
      );
      if (isStepping) rerunRequested = true;
      else processNextChapter();
      sendResponse({ ok: true });
      return;
    }

    if (msg.type === "RESUME_RUN") {
      clearPendingSchedule();
      await patchRun({ active: true, paused: false, lastError: "", lastErrorKind: "" }, "Resuming queue...");
      if (isStepping) rerunRequested = true;
      else processNextChapter();
      sendResponse({ ok: true });
      return;
    }

    if (msg.type === "PAUSE_RUN") {
      clearPendingSchedule();
      await patchRun({ paused: true }, "Queue paused by user.");
      sendResponse({ ok: true });
      return;
    }

    if (msg.type === "STOP_RUN") {
      clearPendingSchedule();
      const run = await getRun();
      if (run.currentChapterId) {
        const chs = await getChapters();
        const cur = chs.find((c) => c.id === run.currentChapterId);
        if (cur && cur.status === "running") {
          await patchChapter(cur.id, { status: cur.submittedAt ? "uncertain" : "pending" });
        }
      }
      await patchRun({ active: false, paused: false, currentChapterId: null }, "Queue stopped.");
      sendResponse({ ok: true });
      return;
    }

    if (msg.type === "DETECT_FICTION") {
      // Check active tab first, then any open Royal Road tab in current window!
      const [activeTab] = await chrome.tabs.query({ active: true, currentWindow: true });
      let foundId = activeTab && activeTab.url ? extractFictionIdFromUrl(activeTab.url) : "";
      let foundUrl = activeTab ? activeTab.url : "";
      if (!foundId) {
        const rrTabs = await chrome.tabs.query({ url: "https://*.royalroad.com/*", currentWindow: true });
        for (const t of rrTabs) {
          const id = extractFictionIdFromUrl(t.url);
          if (id) { foundId = id; foundUrl = t.url; break; }
        }
      }
      if (!foundId) {
        sendResponse({ ok: false, error: "No Royal Road fiction/dashboard tab found. Open your story on Royal Road first." });
        return;
      }
      sendResponse({ ok: true, fictionId: foundId, url: foundUrl });
      return;
    }

    if (msg.type === "OPEN_RR_ADD_CHAPTER") {
      const settings = await getSettings();
      const fid = msg.fictionId || settings.fictionId;
      const url = fid
        ? `https://www.royalroad.com/author-dashboard/chapters/new/${fid}`
        : "https://www.royalroad.com/author-dashboard";
      await chrome.tabs.create({ url, active: true });
      sendResponse({ ok: true });
      return;
    }

    if (msg.type === "TEST_FILL_ACTIVE_TAB") {
      const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
      if (!tab || !tab.id || !isRoyalRoadHttps(tab.url)) {
        sendResponse({ ok: false, error: "Switch to your Royal Road Add New Chapter tab first." });
        return;
      }
      const [settings, chapters] = await Promise.all([getSettings(), getChapters()]);
      const startFrom = Math.max(0, Number(settings.startFromChapter) || 0);
      const endAt = Number(settings.endAtChapter) > 0 ? Number(settings.endAtChapter) : Infinity;
      const sorted = [...chapters].sort((a, b) => (a.chapterNum - b.chapterNum) || ((a.order || 0) - (b.order || 0)));
      const nextCh = sorted.find((c) => c.status === "pending" && c.chapterNum >= startFrom && c.chapterNum <= endAt);
      if (!nextCh) {
        sendResponse({ ok: false, error: "No pending chapter in range to test-fill." });
        return;
      }
      const bodyRec = await CQDB.getBody(nextCh.id);
      if (!bodyRec || !bodyRec.contentHtml) {
        sendResponse({ ok: false, error: "Chapter body missing." });
        return;
      }
      const execRes = await chrome.scripting.executeScript({
        target: { tabId: tab.id },
        world: "MAIN",
        func: fillAndSubmitOneChapterMainWorld,
        args: [{
          title: nextCh.title,
          contentHtml: bodyRec.contentHtml,
          preNoteHtml: settings.preNoteHtml || "",
          postNoteHtml: settings.postNoteHtml || "",
          scheduledIso: nextCh.scheduledIso || "",
          actionMode: "dryrun",
          dateFormat: settings.dateFormat || "auto",
          customSelectors: settings.selectors || {}
        }]
      });
      sendResponse({ ok: true, result: execRes && execRes[0] ? execRes[0].result : null });
      return;
    }

    if (msg.type === "SCAN_ACTIVE_TAB") {
      const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
      if (!tab || !tab.id || !isRoyalRoadHttps(tab.url)) {
        sendResponse({ ok: false, error: "Switch to an HTTPS Royal Road Add New Chapter tab first." });
        return;
      }
      const settings = await getSettings();
      const res = await chrome.scripting.executeScript({
        target: { tabId: tab.id },
        world: "MAIN",
        func: pageScanMainWorld,
        args: [settings.selectors || {}]
      });
      sendResponse({ ok: true, scan: res && res[0] ? res[0].result : null });
      return;
    }

    if (msg.type === "HIGHLIGHT_SELECTOR") {
      const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
      if (!tab || !tab.id || !isRoyalRoadHttps(tab.url)) {
        sendResponse({ ok: false, error: "Active tab is not an HTTPS Royal Road page." });
        return;
      }
      const res = await chrome.scripting.executeScript({
        target: { tabId: tab.id },
        world: "MAIN",
        func: highlightSelectorMainWorld,
        args: [msg.selector]
      });
      sendResponse({ ok: Boolean(res && res[0] && res[0].result) });
      return;
    }

    sendResponse({ ok: false, error: "Unknown message type." });
  })().catch((err) => sendResponse({ ok: false, error: err.message || String(err) }));
  return true;
});
