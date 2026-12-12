// ChapterQueue v4.0 — Pure-JS ZIP / ZIP64 (Google Drive) & DOCX Parser
const ZipDocx = (() => {
  async function inflateRaw(compressedBytes) {
    const stream = new Blob([compressedBytes])
      .stream()
      .pipeThrough(new DecompressionStream("deflate-raw"));
    return new Uint8Array(await new Response(stream).arrayBuffer());
  }

  function decodeFilename(rawBytes, isUtf8) {
    if (isUtf8) {
      return new TextDecoder("utf-8").decode(rawBytes);
    }
    try {
      return new TextDecoder("utf-8", { fatal: true }).decode(rawBytes);
    } catch (_) {
      return new TextDecoder("windows-1252").decode(rawBytes);
    }
  }

  function findEOCD(bytes, view) {
    const minOffset = Math.max(0, bytes.length - 65557);
    for (let i = bytes.length - 22; i >= minOffset; i--) {
      if (
        bytes[i] === 0x50 &&
        bytes[i + 1] === 0x4b &&
        bytes[i + 2] === 0x05 &&
        bytes[i + 3] === 0x06
      ) {
        const commentLen = view.getUint16(i + 20, true);
        if (i + 22 + commentLen === bytes.length) {
          return i;
        }
      }
    }
    return -1;
  }

  async function readZipEntries(arrayBuffer) {
    const bytes = new Uint8Array(arrayBuffer);
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const eocd = findEOCD(bytes, view);
    if (eocd < 0) throw new Error("Invalid ZIP archive (End of Central Directory not found).");

    let entryCount = view.getUint16(eocd + 10, true);
    let cdOffset = view.getUint32(eocd + 16, true);

    // Full ZIP64 support (critical for Google Drive folder exports!)
    if ((entryCount === 0xffff || cdOffset === 0xffffffff) && eocd >= 20) {
      if (view.getUint32(eocd - 20, true) === 0x07064b50) {
        const z64Off = Number(view.getBigUint64(eocd - 12, true));
        if (z64Off + 56 <= bytes.length && view.getUint32(z64Off, true) === 0x06064b50) {
          entryCount = Number(view.getBigUint64(z64Off + 32, true));
          cdOffset = Number(view.getBigUint64(z64Off + 48, true));
        }
      }
    }

    const entries = [];
    let ptr = cdOffset;

    for (let i = 0; i < entryCount; i++) {
      if (ptr + 46 > bytes.length) break;
      if (view.getUint32(ptr, true) !== 0x02014b50) break;

      const flags = view.getUint16(ptr + 8, true);
      const method = view.getUint16(ptr + 10, true);
      let compSize = view.getUint32(ptr + 20, true);
      let uncompSize = view.getUint32(ptr + 24, true);
      const nameLen = view.getUint16(ptr + 28, true);
      const extraLen = view.getUint16(ptr + 30, true);
      const commentLen = view.getUint16(ptr + 32, true);
      let localHeaderOffset = view.getUint32(ptr + 42, true);

      const nameBytes = bytes.subarray(ptr + 46, ptr + 46 + nameLen);
      let name = decodeFilename(nameBytes, Boolean(flags & 0x0800))
        .replace(/\\/g, "/")
        .replace(/^\.\//, "");

      // Parse ZIP64 0x0001 extra field if any 32-bit sentinel is 0xFFFFFFFF
      if (compSize === 0xffffffff || uncompSize === 0xffffffff || localHeaderOffset === 0xffffffff) {
        let ep = ptr + 46 + nameLen;
        const epEnd = Math.min(bytes.length, ep + extraLen);
        while (ep + 4 <= epEnd) {
          const hid = view.getUint16(ep, true);
          const hlen = view.getUint16(ep + 2, true);
          ep += 4;
          if (hid === 0x0001) {
            let zp = ep;
            if (uncompSize === 0xffffffff && zp + 8 <= epEnd) {
              uncompSize = Number(view.getBigUint64(zp, true));
              zp += 8;
            }
            if (compSize === 0xffffffff && zp + 8 <= epEnd) {
              compSize = Number(view.getBigUint64(zp, true));
              zp += 8;
            }
            if (localHeaderOffset === 0xffffffff && zp + 8 <= epEnd) {
              localHeaderOffset = Number(view.getBigUint64(zp, true));
              zp += 8;
            }
            break;
          }
          ep += hlen;
        }
      }

      ptr += 46 + nameLen + extraLen + commentLen;
      if (!name || name.endsWith("/")) continue;
      if (flags & 0x0001) throw new Error(`Encrypted ZIP entry not supported: ${name}`);

      if (localHeaderOffset + 30 > bytes.length || view.getUint32(localHeaderOffset, true) !== 0x04034b50) {
        throw new Error(`Corrupt local header for ZIP entry: ${name}`);
      }
      const lhNameLen = view.getUint16(localHeaderOffset + 26, true);
      const lhExtraLen = view.getUint16(localHeaderOffset + 28, true);
      const dataStart = localHeaderOffset + 30 + lhNameLen + lhExtraLen;
      if (dataStart + compSize > bytes.length) {
        throw new Error(`Truncated ZIP entry: ${name}`);
      }

      const rawSlice = bytes.subarray(dataStart, dataStart + compSize);
      let data;
      if (method === 0) {
        data = new Uint8Array(rawSlice);
      } else if (method === 8) {
        data = await inflateRaw(rawSlice);
      } else {
        throw new Error(`Unsupported ZIP compression method (${method}) for ${name}`);
      }
      entries.push({ name, data });
    }
    return entries;
  }

  function escapeHtml(str) {
    return String(str)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  function firstChildByLocalName(node, localName) {
    for (let c = node.firstChild; c; c = c.nextSibling) {
      if (c.nodeType === 1 && c.localName === localName) return c;
    }
    return null;
  }

  function collectParagraphsFromContainer(container, out) {
    for (let c = container.firstChild; c; c = c.nextSibling) {
      if (c.nodeType !== 1) continue;
      const ln = c.localName;
      if (ln === "p") {
        out.push(c);
      } else if (ln === "sdt") {
        const content = firstChildByLocalName(c, "sdtContent");
        if (content) collectParagraphsFromContainer(content, out);
      } else if (ln === "tbl") {
        for (let tr = c.firstChild; tr; tr = tr.nextSibling) {
          if (tr.nodeType !== 1 || tr.localName !== "tr") continue;
          for (let tc = tr.firstChild; tc; tc = tc.nextSibling) {
            if (tc.nodeType !== 1 || tc.localName !== "tc") continue;
            collectParagraphsFromContainer(tc, out);
          }
        }
      }
    }
  }

  function collectRunsFromParagraph(node, out) {
    for (let c = node.firstChild; c; c = c.nextSibling) {
      if (c.nodeType !== 1) continue;
      const ln = c.localName;
      if (ln === "r") {
        out.push(c);
      } else if (ln === "hyperlink" || ln === "ins" || ln === "smartTag" || ln === "sdtContent") {
        collectRunsFromParagraph(c, out);
      } else if (ln === "sdt") {
        const sc = firstChildByLocalName(c, "sdtContent");
        if (sc) collectRunsFromParagraph(sc, out);
      }
      // Deliberately skip w:del, mc:Fallback, w:moveFrom, w:pict, w:drawing textboxes to prevent duplication!
    }
  }

  async function parseDocxToHtml(arrayBuffer) {
    const entries = await readZipEntries(arrayBuffer);
    const docEntry = entries.find((e) => e.name.toLowerCase() === "word/document.xml");
    if (!docEntry) throw new Error("Not a valid .docx file (missing word/document.xml).");

    const xmlText = new TextDecoder("utf-8").decode(docEntry.data);
    const parser = new DOMParser();
    const xml = parser.parseFromString(xmlText, "application/xml");
    if (xml.getElementsByTagName("parsererror").length > 0) {
      throw new Error("Malformed word/document.xml inside .docx file.");
    }

    const body =
      firstChildByLocalName(xml.documentElement, "body") ||
      xml.getElementsByTagName("w:body")[0] ||
      xml.documentElement;

    const pNodes = [];
    collectParagraphsFromContainer(body, pNodes);

    const paragraphs = [];
    for (const p of pNodes) {
      const pPr = firstChildByLocalName(p, "pPr");
      let isHeading = false;
      let pageBreakBefore = false;
      if (pPr) {
        const pStyle = firstChildByLocalName(pPr, "pStyle");
        if (pStyle) {
          const val = (pStyle.getAttribute("w:val") || pStyle.getAttribute("val") || "").toLowerCase();
          if (val.startsWith("heading") || val === "title") isHeading = true;
        }
        const pbBefore = firstChildByLocalName(pPr, "pageBreakBefore");
        if (pbBefore) {
          const pv = pbBefore.getAttribute("w:val") || pbBefore.getAttribute("val");
          if (pv !== "0" && pv !== "false") pageBreakBefore = true;
        }
      }

      if (pageBreakBefore) {
        paragraphs.push({ html: "", plain: "___CQ_PAGE_BREAK___", isHeading: false, isPageBreak: true });
      }

      const runs = [];
      collectRunsFromParagraph(p, runs);

      let htmlParts = [];
      let plainParts = [];

      const flushSegment = () => {
        const plain = plainParts.join("").trim();
        if (plain) {
          paragraphs.push({
            html: `<p>${htmlParts.join("")}</p>`,
            plain,
            isHeading,
            isPageBreak: false
          });
        }
        htmlParts = [];
        plainParts = [];
      };

      for (const run of runs) {
        const rPr = firstChildByLocalName(run, "rPr");
        let bold = false, italic = false, underline = false;
        if (rPr) {
          const bEl = firstChildByLocalName(rPr, "b");
          const iEl = firstChildByLocalName(rPr, "i");
          const uEl = firstChildByLocalName(rPr, "u");
          const getFlag = (el) => {
            if (!el) return false;
            const v = el.getAttribute("w:val") || el.getAttribute("val");
            return v !== "0" && v !== "false" && v !== "none";
          };
          bold = getFlag(bEl);
          italic = getFlag(iEl);
          underline = getFlag(uEl);
        }

        let runText = "";
        const flushRunText = () => {
          if (!runText) return;
          plainParts.push(runText);
          let seg = escapeHtml(runText).replace(/\n/g, "<br>");
          if (bold) seg = `<strong>${seg}</strong>`;
          if (italic) seg = `<em>${seg}</em>`;
          if (underline) seg = `<u>${seg}</u>`;
          htmlParts.push(seg);
          runText = "";
        };

        for (let c = run.firstChild; c; c = c.nextSibling) {
          if (c.nodeType !== 1) continue;
          const ln = c.localName;
          if (ln === "t") runText += c.textContent || "";
          else if (ln === "tab") runText += "    ";
          else if (ln === "cr") runText += "\n";
          else if (ln === "noBreakHyphen") runText += "-";
          else if (ln === "br") {
            const brType = c.getAttribute("w:type") || c.getAttribute("type");
            if (brType === "page") {
              flushRunText();
              flushSegment();
              paragraphs.push({ html: "", plain: "___CQ_PAGE_BREAK___", isHeading: false, isPageBreak: true });
            } else {
              runText += "\n";
            }
          }
        }
        flushRunText();
      }
      flushSegment();
    }

    return {
      html: paragraphs.filter((p) => p.html).map((p) => p.html).join("\n"),
      plain: paragraphs.map((p) => p.plain).join("\n\n"),
      paragraphs
    };
  }

  return { readZipEntries, parseDocxToHtml };
})();
if (typeof module !== "undefined" && module.exports) module.exports = ZipDocx;
