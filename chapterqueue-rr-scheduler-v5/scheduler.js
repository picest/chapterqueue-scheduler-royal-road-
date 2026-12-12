// ChapterQueue v4.0 — DST-safe, Monotonic Schedule Date Calculator
const ChapterScheduler = (() => {
  const DAY_KEYS = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];

  function pad2(n) {
    return String(n).padStart(2, "0");
  }

  function formatLocalISO(d) {
    return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}T${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
  }

  function parseLocalISO(iso) {
    if (!iso) return null;
    const m = String(iso).match(/^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})/);
    if (!m) {
      const d = new Date(iso);
      return Number.isNaN(d.getTime()) ? null : d;
    }
    return new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]), Number(m[4]), Number(m[5]), 0, 0);
  }

  function formatHuman(iso) {
    const d = parseLocalISO(iso);
    if (!d) return "Unscheduled";
    return d.toLocaleString(undefined, {
      weekday: "short",
      month: "short",
      day: "numeric",
      year: "numeric",
      hour: "2-digit",
      minute: "2-digit"
    });
  }

  function sortChapters(chapters) {
    return [...(chapters || [])].sort(
      (a, b) => (Number(a.chapterNum) - Number(b.chapterNum)) || ((a.order || 0) - (b.order || 0))
    );
  }

  function generateSlots(count, config) {
    const {
      startDate,
      startTime = "18:00",
      mode = "weekdays",
      weekdays = { mon: 1, tue: 1, wed: 1, thu: 1, fri: 1, sat: 1, sun: 1 },
      sameDayGapHours = 6,
      intervalHours = 24
    } = config;

    const warnings = [];
    if (!startDate || count <= 0) return { slots: [], warnings, error: !startDate ? "Pick a First Release Date." : "" };
    const [yr, mo, dy] = startDate.split("-").map(Number);
    const [hr, mn] = (startTime || "18:00").split(":").map(Number);
    if (!yr || !mo || !dy) return { slots: [], warnings, error: "Invalid First Release Date." };

    const slots = [];
    let lastTs = -Infinity;

    if (mode === "interval") {
      const hrs = Math.max(1, Number(intervalHours) || 24);
      const isWholeDays = hrs % 24 === 0;
      const dayStep = hrs / 24;
      for (let i = 0; i < count; i++) {
        // Wall-clock day math prevents DST 1-hour drift!
        const dt = isWholeDays
          ? new Date(yr, mo - 1, dy + i * dayStep, hr || 0, mn || 0, 0, 0)
          : new Date(new Date(yr, mo - 1, dy, hr || 0, mn || 0, 0, 0).getTime() + i * hrs * 3600 * 1000);
        slots.push(formatLocalISO(dt));
      }
      return { slots, warnings, error: "" };
    }

    const totalWeekly = DAY_KEYS.reduce((acc, k) => acc + Math.max(0, Number(weekdays[k]) || 0), 0);
    if (totalWeekly <= 0) {
      return { slots: [], warnings, error: "Set at least 1 weekday to ≥ 1 chapter." };
    }

    const gap = Math.max(1, Number(sameDayGapHours) || 6);
    let overflowWarned = false;
    let dayOffset = 0;

    while (slots.length < count && dayOffset < 3650) {
      const baseDay = new Date(yr, mo - 1, dy + dayOffset, hr || 0, mn || 0, 0, 0);
      const dayKey = DAY_KEYS[baseDay.getDay()];
      const perDay = Math.max(0, Number(weekdays[dayKey]) || 0);

      for (let s = 0; s < perDay && slots.length < count; s++) {
        const slotHour = (hr || 0) + s * gap;
        if (slotHour >= 24 && !overflowWarned) {
          overflowWarned = true;
          warnings.push(`Same-day gap (${gap}h × ${perDay}/day starting at ${startTime}) crosses midnight; slots were kept strictly chronological.`);
        }
        let slotDate = new Date(baseDay.getFullYear(), baseDay.getMonth(), baseDay.getDate(), slotHour, mn || 0, 0, 0);
        if (slotDate.getTime() <= lastTs) {
          slotDate = new Date(lastTs + 60 * 60 * 1000); // guarantee strictly monotonic, zero collisions
        }
        lastTs = slotDate.getTime();
        slots.push(formatLocalISO(slotDate));
      }
      dayOffset++;
    }
    return { slots, warnings, error: "" };
  }

  function applyScheduleToChapters(chapters, config) {
    const startFrom = Math.max(0, Number(config.startFromChapter) || 0);
    const endAt = Number(config.endAtChapter) > 0 ? Number(config.endAtChapter) : Infinity;

    const sorted = sortChapters(chapters);
    const eligible = [];

    for (const ch of sorted) {
      if (ch.status === "scheduled" || ch.status === "drafted" || ch.status === "running") continue;
      if (ch.chapterNum < startFrom || ch.chapterNum > endAt) {
        ch.status = "skipped";
        ch.scheduledIso = "";
        ch.error = `Outside range (${startFrom}${endAt < Infinity ? "–" + endAt : "+"})`;
      } else {
        if (ch.status === "skipped") {
          ch.status = "pending";
          ch.error = "";
        }
        if (ch.status === "pending") {
          eligible.push(ch);
        }
      }
    }

    const { slots, warnings, error } = generateSlots(eligible.length, config);
    for (let i = 0; i < eligible.length; i++) {
      eligible[i].scheduledIso = slots[i] || "";
    }
    return { chapters: sorted, eligibleCount: eligible.length, warnings, error };
  }

  return { formatLocalISO, parseLocalISO, formatHuman, sortChapters, generateSlots, applyScheduleToChapters };
})();
if (typeof module !== "undefined" && module.exports) module.exports = ChapterScheduler;
