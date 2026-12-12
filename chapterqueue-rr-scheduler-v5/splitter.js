// ChapterQueue v4.0 — Smart Chapter Splitter, DOCX-HTML Splitter & Guardrails
const ChapterSplitter = (() => {
  const CHAPTER_HEADING_RE = /^(?:chapter|ch\.?)\s*#?\s*(\d+(?:\.\d+)?|[IVXLCDM]+)(?:\s*(?:[:\-–—.]\s*|\s+)(.*))?$/i;
  const PROLOGUE_RE = /^(prologue|epilogue|interlude(?:\s+\d+)?)(?:\s*[:\-–—.]\s*(.*))?$/i;
  const STRONG_DIVIDER_RE = /^(?:={3,}|___CQ_PAGE_BREAK___)\s*$/;
  const ALL_DIVIDER_RE = /^(?:={3,}|-{3,}|\*{3,}|_{3,}|~{3,}|___CQ_PAGE_BREAK___)\s*$/;
  const END_MARKER_RE = /^(?:[=\-*~_]{2,}\s*)?end\s+of\s+chapter\b.*$/i;

  function romanToInt(s) {
    const map = { I: 1, V: 5, X: 10, L: 50, C: 100, D: 500, M: 1000 };
    const up = String(s || "").toUpperCase();
    if (!up || !/^M{0,3}(CM|CD|D?C{0,3})(XC|XL|L?X{0,3})(IX|IV|V?I{0,3})$/.test(up)) return null;
    let total = 0;
    for (let i = 0; i < up.length; i++) {
      const cur = map[up[i]];
      const next = map[up[i + 1]] || 0;
      total += cur < next ? -cur : cur;
    }
    return total || null;
  }

  function stripMarkdownDecor(line) {
    return String(line || "")
      .trim()
      .replace(/^#{1,6}\s*/, "")
      .replace(/^\*{1,3}(.+?)\*{1,3}$/, "$1")
      .replace(/^_{1,3}(.+?)_{1,3}$/, "$1")
      .trim();
  }

  function matchHeading(line) {
    const clean = stripMarkdownDecor(line);
    if (!clean || clean.length > 140) return null;
    const m = clean.match(CHAPTER_HEADING_RE);
    if (m) {
      const rawNum = m[1];
      const num = /^\d/.test(rawNum) ? parseFloat(rawNum) : romanToInt(rawNum);
      if (num !== null && !Number.isNaN(num)) {
        const sub = (m[2] || "").trim();
        return {
          chapterNum: num,
          title: sub ? `Chapter ${num}: ${sub}` : `Chapter ${num}`
        };
      }
    }
    const pm = clean.match(PROLOGUE_RE);
    if (pm) {
      const label = pm[1].trim();
      const sub = (pm[2] || "").trim();
      return {
        chapterNum: /prologue/i.test(label) ? 0 : null,
        title: sub ? `${label}: ${sub}` : label
      };
    }
    return null;
  }

  function escapeHtml(str) {
    return String(str)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  function plainToHtml(text) {
    const cleaned = String(text || "").replace(/\r\n/g, "\n").replace(/\r/g, "\n").trim();
    if (!cleaned) return "";
    return cleaned
      .split(/\n{2,}/)
      .map((blk) => {
        const lines = blk.split("\n").map((l) => escapeHtml(l.trim())).filter(Boolean);
        return lines.length ? `<p>${lines.join("<br>")}</p>` : "";
      })
      .filter(Boolean)
      .join("\n");
  }

  function htmlToPlain(html) {
    const spaced = String(html || "")
      .replace(/<\/(p|div|br|li|h[1-6]|tr)>/gi, " ")
      .replace(/<br\s*\/?>/gi, " ")
      .replace(/<[^>]+>/g, "");
    return spaced.replace(/\s+/g, " ").trim();
  }

  function countWords(text, isHtml = false) {
    const plain = isHtml ? htmlToPlain(text) : String(text || "");
    const m = plain.trim().match(/\S+/g);
    return m ? m.length : 0;
  }

  async function sha256Hex(str) {
    const buf = new TextEncoder().encode(String(str || ""));
    const hash = await crypto.subtle.digest("SHA-256", buf);
    return Array.from(new Uint8Array(hash))
      .map((b) => b.toString(16).padStart(2, "0"))
      .join("")
      .slice(0, 24);
  }

  function isNoiseLine(line) {
    const t = String(line || "").trim();
    return (
      t === "___CQ_PAGE_BREAK___" ||
      END_MARKER_RE.test(t) ||
      /^={3,}\s*$/.test(t)
    );
  }

  function cleanNoiseLines(text, stripMarkers = true) {
    return String(text || "")
      .replace(/\r\n/g, "\n")
      .split("\n")
      .filter((line) => {
        const t = line.trim();
        if (t === "___CQ_PAGE_BREAK___") return false;
        if (stripMarkers && (END_MARKER_RE.test(t) || /^={3,}\s*$/.test(t))) return false;
        return true;
      })
      .join("\n")
      .trim();
  }

  function parseChapterFromFilename(filename, fallbackNum = 1) {
    const base = String(filename || "")
      .split(/[\\/]/)
      .pop()
      .replace(/\.(docx|txt|md|html|htm)$/i, "")
      .replace(/\s*\(\d+\)\s*$/, "") // strip Google Drive duplicate suffix "(1)"
      .trim();

    if (/^prologue\b/i.test(base)) {
      return { chapterNum: 0, title: base };
    }
    const chMatch = base.match(/(?:chapter|ch\.?)[\s_#-]*(\d+(?:\.\d+)?)(?:[\s_]*[:\-–—_][\s_]*(.*)|\s+(.*))?/i);
    if (chMatch) {
      const num = parseFloat(chMatch[1]);
      const sub = (chMatch[2] || chMatch[3] || "").trim();
      return {
        chapterNum: num,
        title: sub ? `Chapter ${num}: ${sub}` : `Chapter ${num}`
      };
    }
    const leadNum = base.match(/^(\d+(?:\.\d+)?)(?:[\s_]*[:\-–—_.]\s*(.*))?$/);
    if (leadNum) {
      const num = parseFloat(leadNum[1]);
      const sub = (leadNum[2] || "").trim();
      return {
        chapterNum: num,
        title: sub ? `Chapter ${num}: ${sub}` : `Chapter ${num}`
      };
    }
    const anyNum = base.match(/(\d+)/);
    return {
      chapterNum: anyNum ? parseInt(anyNum[1], 10) : fallbackNum,
      title: base || `Chapter ${fallbackNum}`
    };
  }

  function naturalSortFiles(fileEntries) {
    return [...fileEntries].sort((a, b) => {
      const pa = parseChapterFromFilename(a.name, 999999);
      const pb = parseChapterFromFilename(b.name, 999999);
      if (pa.chapterNum !== pb.chapterNum) return pa.chapterNum - pb.chapterNum;
      return a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: "base" });
    });
  }

  /**
   * Splits parsed DOCX paragraphs while preserving <strong>/<em>/<u> HTML!
   * Returns an array of chapters (length 1 if single-chapter doc, >=2 if multi-chapter).
   */
  function splitDocxParagraphs(paragraphs, fallbackMeta, stripMarkers = true) {
    if (!paragraphs || !paragraphs.length) return [];

    // Identify heading or strong chapter-break indices
    const splitPoints = [];
    for (let i = 0; i < paragraphs.length; i++) {
      const p = paragraphs[i];
      if (p.isPageBreak) {
        splitPoints.push({ idx: i, type: "break" });
        continue;
      }
      const hm = matchHeading(p.plain);
      if (hm) {
        splitPoints.push({ idx: i, type: "heading", meta: hm });
        continue;
      }
      if (END_MARKER_RE.test(p.plain.trim()) || STRONG_DIVIDER_RE.test(p.plain.trim())) {
        splitPoints.push({ idx: i, type: "break" });
      }
    }

    const headingPoints = splitPoints.filter((s) => s.type === "heading");

    // Case A: Multiple chapter headings inside one .docx (or 1 heading after substantial prose)
    if (headingPoints.length >= 2 || (headingPoints.length === 1 && headingPoints[0].idx > 2)) {
      const chapters = [];
      let nextNum = fallbackMeta.chapterNum || 1;

      // Preserve prose before the first heading!
      if (headingPoints[0].idx > 0) {
        const preSlice = paragraphs
          .slice(0, headingPoints[0].idx)
          .filter((p) => !p.isPageBreak && !(stripMarkers && isNoiseLine(p.plain)));
        const preHtml = preSlice.map((p) => p.html).join("\n");
        const preWc = countWords(preHtml, true);
        if (preWc >= 20) {
          const preNum = headingPoints[0].meta.chapterNum > 1 ? headingPoints[0].meta.chapterNum - 1 : nextNum;
          chapters.push({
            chapterNum: preNum,
            title: `Chapter ${preNum}`,
            contentHtml: preHtml,
            wordCount: preWc
          });
        }
      }

      for (let h = 0; h < headingPoints.length; h++) {
        const cur = headingPoints[h];
        const endIdx = h + 1 < headingPoints.length ? headingPoints[h + 1].idx : paragraphs.length;
        const bodySlice = paragraphs
          .slice(cur.idx + 1, endIdx)
          .filter((p) => !p.isPageBreak && !(stripMarkers && isNoiseLine(p.plain)));
        const html = bodySlice.map((p) => p.html).join("\n");
        const wc = countWords(html, true);
        if (wc === 0) continue;
        const chNum = cur.meta.chapterNum !== null ? cur.meta.chapterNum : nextNum;
        nextNum = Math.floor(chNum) + 1;
        chapters.push({
          chapterNum: chNum,
          title: cur.meta.title,
          contentHtml: html,
          wordCount: wc
        });
      }
      if (chapters.length >= 1) return chapters;
    }

    // Case B: Strong breaks (page breaks / === / END OF CHAPTER) separating multiple chapters
    const breakPoints = splitPoints.filter((s) => s.type === "break");
    if (breakPoints.length >= 1) {
      const chunks = [];
      let buf = [];
      for (const p of paragraphs) {
        if (p.isPageBreak || END_MARKER_RE.test(p.plain.trim()) || STRONG_DIVIDER_RE.test(p.plain.trim())) {
          if (buf.length) { chunks.push(buf); buf = []; }
        } else {
          buf.push(p);
        }
      }
      if (buf.length) chunks.push(buf);
      const validChunks = chunks.filter((ch) => countWords(ch.map((p) => p.html).join("\n"), true) >= 30);
      if (validChunks.length >= 2) {
        let nextNum = fallbackMeta.chapterNum || 1;
        return validChunks.map((chunk) => {
          let chNum = nextNum;
          let title = `Chapter ${chNum}`;
          let body = chunk;
          const firstHm = matchHeading(chunk[0].plain);
          if (firstHm) {
            chNum = firstHm.chapterNum !== null ? firstHm.chapterNum : nextNum;
            title = firstHm.title;
            body = chunk.slice(1);
          }
          nextNum = Math.floor(chNum) + 1;
          const html = body.filter((p) => !(stripMarkers && isNoiseLine(p.plain))).map((p) => p.html).join("\n");
          return { chapterNum: chNum, title, contentHtml: html, wordCount: countWords(html, true) };
        });
      }
    }

    // Case C: Single-chapter .docx — strip leading duplicate "Chapter N" line if present
    let bodyParas = paragraphs.filter((p) => !p.isPageBreak && !(stripMarkers && isNoiseLine(p.plain)));
    let chNum = fallbackMeta.chapterNum;
    let title = fallbackMeta.title;
    if (bodyParas.length > 1) {
      const firstHm = matchHeading(bodyParas[0].plain);
      if (firstHm) {
        if (firstHm.chapterNum !== null) chNum = firstHm.chapterNum;
        title = firstHm.title;
        bodyParas = bodyParas.slice(1);
      }
    }
    const html = bodyParas.map((p) => p.html).join("\n");
    return [{
      chapterNum: chNum,
      title,
      contentHtml: html,
      wordCount: countWords(html, true)
    }];
  }

  /**
   * Smartly splits pasted plain text into individual chapters.
   */
  function splitText(rawText, options = {}) {
    const {
      mode = "auto",
      startNum = 1,
      customRegex = "",
      stripMarkers = true,
      titleTemplate = "Chapter {n}"
    } = options;

    const normalized = String(rawText || "").replace(/\r\n/g, "\n").replace(/\r/g, "\n").trim();
    if (!normalized) return [];

    if (mode === "single") {
      const body = cleanNoiseLines(normalized, stripMarkers);
      return [{
        chapterNum: startNum,
        title: titleTemplate.replace("{n}", String(startNum)),
        contentHtml: plainToHtml(body),
        wordCount: countWords(body, false)
      }];
    }

    if (mode === "custom" && customRegex) {
      let re;
      try {
        re = new RegExp(customRegex, "gim");
      } catch (e) {
        throw new Error(`Invalid custom regex: ${e.message}`);
      }
      const matches = [];
      let m;
      while ((m = re.exec(normalized)) !== null) {
        matches.push({ idx: m.index, len: m[0].length });
        if (m[0].length === 0) re.lastIndex++;
      }
      if (matches.length >= 1) {
        const chunks = [];
        if (matches[0].idx > 40) chunks.push(normalized.slice(0, matches[0].idx));
        for (let i = 0; i < matches.length; i++) {
          const end = i + 1 < matches.length ? matches[i + 1].idx : normalized.length;
          chunks.push(normalized.slice(matches[i].idx, end));
        }
        let nextNum = startNum;
        return chunks
          .map((c) => cleanNoiseLines(c, stripMarkers))
          .filter(Boolean)
          .map((body) => {
            const firstLine = body.split("\n")[0];
            const hm = matchHeading(firstLine);
            if (hm) {
              const cn = hm.chapterNum !== null ? hm.chapterNum : nextNum;
              nextNum = Math.floor(cn) + 1;
              const rest = body.split("\n").slice(1).join("\n").trim() || body;
              return { chapterNum: cn, title: hm.title, contentHtml: plainToHtml(rest), wordCount: countWords(rest, false) };
            }
            const cn = nextNum++;
            return { chapterNum: cn, title: titleTemplate.replace("{n}", String(cn)), contentHtml: plainToHtml(body), wordCount: countWords(body, false) };
          });
      }
    }

    const lines = normalized.split("\n");

    // Pass 1: Explicit Chapter / Prologue headings
    const headingIndices = [];
    for (let i = 0; i < lines.length; i++) {
      const hm = matchHeading(lines[i]);
      if (hm) headingIndices.push({ lineIdx: i, ...hm });
    }

    if ((mode === "auto" || mode === "headings") && (headingIndices.length >= 2 || (headingIndices.length === 1 && headingIndices[0].lineIdx > 2))) {
      const chapters = [];
      let nextNum = startNum;

      // Preserve text BEFORE the first heading (never drop Chapter 59 if its header was stripped!)
      if (headingIndices[0].lineIdx > 0) {
        const preBody = cleanNoiseLines(lines.slice(0, headingIndices[0].lineIdx).join("\n"), stripMarkers);
        if (countWords(preBody, false) >= 20) {
          const preNum = headingIndices[0].chapterNum > 1 ? headingIndices[0].chapterNum - 1 : nextNum;
          chapters.push({
            chapterNum: preNum,
            title: titleTemplate.replace("{n}", String(preNum)),
            contentHtml: plainToHtml(preBody),
            wordCount: countWords(preBody, false)
          });
        }
      }

      for (let h = 0; h < headingIndices.length; h++) {
        const cur = headingIndices[h];
        const nextLine = h + 1 < headingIndices.length ? headingIndices[h + 1].lineIdx : lines.length;
        const body = cleanNoiseLines(lines.slice(cur.lineIdx + 1, nextLine).join("\n"), stripMarkers);
        if (!body) continue;
        const chNum = cur.chapterNum !== null ? cur.chapterNum : nextNum;
        nextNum = Math.floor(chNum) + 1;
        chapters.push({
          chapterNum: chNum,
          title: cur.title,
          contentHtml: plainToHtml(body),
          wordCount: countWords(body, false)
        });
      }
      if (chapters.length >= 1) return chapters;
    }

    // Pass 2: Dividers (auto only splits on strong chapter dividers === / END OF CHAPTER / page breaks, NOT in-chapter *** scene breaks!)
    if (mode === "auto" || mode === "dividers") {
      const divRe = mode === "dividers" ? ALL_DIVIDER_RE : STRONG_DIVIDER_RE;
      const chunks = [];
      let buf = [];
      for (const line of lines) {
        const t = line.trim();
        if (END_MARKER_RE.test(t) || divRe.test(t)) {
          const joined = cleanNoiseLines(buf.join("\n"), stripMarkers);
          if (joined.length > 0) chunks.push(joined);
          buf = [];
        } else {
          buf.push(line);
        }
      }
      const tail = cleanNoiseLines(buf.join("\n"), stripMarkers);
      if (tail.length > 0) chunks.push(tail);

      if (chunks.length >= 2) {
        let nextNum = startNum;
        return chunks.map((body) => {
          const firstLine = body.split("\n")[0];
          const hm = matchHeading(firstLine);
          if (hm) {
            const cn = hm.chapterNum !== null ? hm.chapterNum : nextNum;
            nextNum = Math.floor(cn) + 1;
            const rest = body.split("\n").slice(1).join("\n").trim() || body;
            return { chapterNum: cn, title: hm.title, contentHtml: plainToHtml(rest), wordCount: countWords(rest, false) };
          }
          const cn = nextNum++;
          return { chapterNum: cn, title: titleTemplate.replace("{n}", String(cn)), contentHtml: plainToHtml(body), wordCount: countWords(body, false) };
        });
      }
    }

    // Pass 3: Blank-line breaks (3+ empty lines) when selected OR auto-fallback on huge pastes
    const totalWords = countWords(normalized, false);
    if (mode === "blanklines" || (mode === "auto" && totalWords > 4000)) {
      const rawChunks = normalized.split(/\n{4,}/).map((c) => cleanNoiseLines(c, stripMarkers)).filter(Boolean);
      const avgWords = rawChunks.length ? totalWords / rawChunks.length : 0;
      if (rawChunks.length >= 2 && (mode === "blanklines" || avgWords >= 450)) {
        let nextNum = startNum;
        return rawChunks.map((body) => {
          const cn = nextNum++;
          return { chapterNum: cn, title: titleTemplate.replace("{n}", String(cn)), contentHtml: plainToHtml(body), wordCount: countWords(body, false) };
        });
      }
    }

    // Single chapter fallback
    let singleNum = startNum;
    let singleTitle = titleTemplate.replace("{n}", String(startNum));
    let singleBody = cleanNoiseLines(normalized, stripMarkers);
    const fm = matchHeading(lines[0]);
    if (fm) {
      if (fm.chapterNum !== null) singleNum = fm.chapterNum;
      singleTitle = fm.title;
      singleBody = cleanNoiseLines(lines.slice(1).join("\n"), stripMarkers);
    }
    return [{
      chapterNum: singleNum,
      title: singleTitle,
      contentHtml: plainToHtml(singleBody),
      wordCount: countWords(singleBody, false)
    }];
  }

  function detectMergedWarning(chapters) {
    const warnings = [];
    for (const ch of chapters) {
      const wc = ch.wordCount || countWords(ch.contentHtml, true);
      if (wc > 6000) {
        warnings.push(`"${ch.title}" has ${wc.toLocaleString()} words — looks like multiple chapters merged into one!`);
      }
    }
    return warnings;
  }

  return {
    plainToHtml,
    htmlToPlain,
    countWords,
    sha256Hex,
    cleanNoiseLines,
    parseChapterFromFilename,
    naturalSortFiles,
    splitDocxParagraphs,
    splitText,
    detectMergedWarning
  };
})();
if (typeof module !== "undefined" && module.exports) module.exports = ChapterSplitter;
