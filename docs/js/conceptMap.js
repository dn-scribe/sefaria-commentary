// Concept maps: the file format (parse/validate), merging between devices,
// and drawing a map as SVG for the screen, for print and for Word.
// No app state or DOM here - app.js owns the map screen. The format is
// documented in CONCEPT_MAPS.md.
window.SC = window.SC || {};

SC.ConceptMap = (function () {
  const FORMAT = "sefaria-commentary/concept-map";
  const VERSION = 1;
  const SIDES = ["right", "center", "left"];

  function escapeXml(s) {
    return String(s).replace(/[&<>"']/g, (c) => "&#" + c.charCodeAt(0) + ";");
  }

  // "Likutei Moharan 50:1:3" -> the reader section "Likutei Moharan 50:1"
  // and the paragraph's 0-based position in it.
  function splitRef(ref) {
    const m = /^(.*):(\d+)$/.exec(ref);
    return m ? { section: m[1], index: Number(m[2]) - 1 } : null;
  }

  function isWithin(ref, parent) {
    return ref === parent || ref.startsWith(parent + ":") || ref.startsWith(parent + " ");
  }

  // Throws an Error with a message for the user when the file isn't usable.
  function parse(text) {
    let raw;
    try {
      raw = JSON.parse(text);
    } catch (e) {
      throw new Error("הקובץ אינו קובץ JSON תקין");
    }
    if (!raw || raw.format !== FORMAT) throw new Error("הקובץ אינו קובץ מפת מושגים");
    if (raw.version !== VERSION) throw new Error(`גרסת הפורמט של המפה (${raw.version}) אינה נתמכת`);
    return normalize(raw);
  }

  function normalize(raw) {
    const str = (v, max) => (typeof v === "string" ? v.trim().slice(0, max) : "");
    const ref = str(raw.ref, 200);
    if (!ref) throw new Error("חסרה במפה הפניה (ref) לפרק שאליו היא שייכת");
    if (!Array.isArray(raw.concepts)) throw new Error("חסרה במפה רשימת מושגים (concepts)");

    const ids = new Set();
    const concepts = raw.concepts.map((c, i) => {
      const id = str(c && c.id, 80);
      const label = str(c && c.label, 80);
      if (!id || !label) throw new Error(`למושג מספר ${i + 1} חסר מזהה (id) או שם (label)`);
      if (ids.has(id)) throw new Error(`המזהה "${id}" מופיע פעמיים`);
      ids.add(id);
      const refs = (Array.isArray(c.refs) ? c.refs : []).map((r) => str(r, 200));
      refs.forEach((r) => {
        if (!splitRef(r) || !isWithin(r, ref)) throw new Error(`ההפניה "${r}" במושג "${label}" אינה פסקה בתוך ${ref}`);
      });
      return {
        id,
        label,
        refs,
        side: SIDES.includes(c.side) ? c.side : "right",
        row: Number.isFinite(c.row) ? Math.min(Math.max(c.row, 0), 200) : null,
        origin: c.origin === "note" ? "note" : "text",
      };
    });
    const links = (Array.isArray(raw.links) ? raw.links : []).map((l, i) => {
      if (!l || !ids.has(l.from) || !ids.has(l.to)) throw new Error(`קשר מספר ${i + 1} מפנה למושג שאינו במפה`);
      return {
        from: l.from,
        to: l.to,
        label: str(l.label, 60),
        type: l.type === "opposition" ? "opposition" : "relation",
        origin: l.origin === "note" ? "note" : "text",
      };
    });
    placeMissingRows(concepts);
    const col = raw.columns || {};
    return {
      format: FORMAT,
      version: VERSION,
      ref,
      title: str(raw.title, 200),
      columns: { right: str(col.right, 30), left: str(col.left, 30) },
      concepts,
      links,
    };
  }

  // A concept with no row goes below everything already in its column.
  function placeMissingRows(concepts) {
    concepts.forEach((c) => {
      if (c.row === null) c.row = nextRow(concepts, c.side);
    });
  }

  function nextRow(concepts, side) {
    const rows = concepts.filter((c) => c.side === side && c.row !== null).map((c) => c.row);
    return rows.length ? Math.max(...rows) + 1 : 0;
  }

  // ---------- Per-book storage ----------
  // book.conceptMaps[map.ref] = map + updatedAt, or { deleted, updatedAt } so
  // a deletion also reaches the other devices.
  function list(book) {
    return Object.values(book.conceptMaps || {}).filter((m) => !m.deleted);
  }

  function forSection(book, sectionRef) {
    return list(book).find((m) => isWithin(sectionRef, m.ref)) || null;
  }

  function conceptsAt(book, ref) {
    const map = forSection(book, ref);
    return map ? map.concepts.filter((c) => c.refs.includes(ref)) : [];
  }

  // Newest version of each map wins, whichever copy of the book won.
  // Returns true if b changed.
  function mergeInto(b, other) {
    let changed = false;
    Object.entries(other.conceptMaps || {}).forEach(([ref, m]) => {
      const mine = (b.conceptMaps || {})[ref];
      if (mine && (mine.updatedAt || 0) >= (m.updatedAt || 0)) return;
      b.conceptMaps = { ...(b.conceptMaps || {}), [ref]: m };
      changed = true;
    });
    return changed;
  }

  // ---------- Drawing ----------
  const X = { left: 82, center: 200, right: 318 };
  const HALF = { left: 62, center: 39, right: 62 };
  const H = 25; // half the height of a concept box
  const ROW = 110;
  const TOP = 60;
  const HONEY = "#f2b632";
  const WINE = "#54182f";
  const INK = "#2a0f1c";
  const CREAM = "#fbe6d0";

  const SCREEN = {
    bg: { left: WINE, right: HONEY },
    box: { left: "#7c2a49", center: "#ffffff", right: "#fff3d1" },
    text: { left: "#ffffff", center: INK, right: INK },
    line: { left: CREAM, right: INK },
    stroke: { left: "none", center: "none", right: "none" },
    border: { left: 1.5, center: 1.5, right: 1.5 },
    link: 1.6,
    hot: { left: "#ffd257", right: "#a3123f" },
    opposition: "#c98a6a",
  };
  // On paper: outlines only, no filled areas, to save ink. The columns also
  // differ by border width, so they stay distinct in black and white.
  const PAPER = {
    bg: { left: "#ffffff", right: "#ffffff" },
    box: { left: "#ffffff", center: "#ffffff", right: "#ffffff" },
    text: { left: INK, center: INK, right: INK },
    line: { left: "#444444", right: "#444444" },
    stroke: { left: WINE, center: "#444444", right: "#a87400" },
    border: { left: 2.6, center: 1.5, right: 1.1 },
    link: 1.1,
    hot: { left: "#444444", right: "#444444" },
    opposition: "#999999",
  };

  // A label breaks at the point that makes its longest line shortest.
  function wrap(label, max) {
    const words = label.split(/\s+/);
    if (label.length <= max || words.length === 1) return [label];
    let best = null;
    const consider = (lines) => {
      const w = Math.max(...lines.map((l) => l.length)) + lines.length * 0.1;
      if (!best || w < best.w) best = { w, lines };
    };
    for (let i = 1; i < words.length; i++) {
      const a = words.slice(0, i).join(" ");
      consider([a, words.slice(i).join(" ")]);
      if (label.length > max * 2) {
        for (let j = i + 1; j < words.length; j++) consider([a, words.slice(i, j).join(" "), words.slice(j).join(" ")]);
      }
    }
    return best.lines;
  }

  // Vertical position per concept; concepts sharing a spot are pushed down.
  function layout(map) {
    const pos = {};
    SIDES.forEach((side) => {
      let last = -Infinity;
      map.concepts
        .filter((c) => c.side === side)
        .sort((a, b) => a.row - b.row)
        .forEach((c) => {
          const y = Math.max(TOP + c.row * ROW, last + 2 * H + 25);
          pos[c.id] = { side, x: X[side], y };
          last = y;
        });
    });
    return pos;
  }

  // opts: { selected: concept id, paper: true for print/Word }
  function toSvg(map, opts) {
    const { selected = null, paper = false } = opts || {};
    const P = paper ? PAPER : SCREEN;
    const pos = layout(map);
    const all = Object.values(pos);
    const height = Math.max(TOP, ...all.map((p) => p.y)) + 50;
    const between = (side, y1, y2) =>
      all.some((p) => p.side === side && p.y > Math.min(y1, y2) + 1 && p.y < Math.max(y1, y2) - 1);
    // The height closest to y, between lo and hi, with no concept box there.
    const gapNear = (side, y, lo, hi) => {
      const free = (v) => v > lo + 2 * H && v < hi - 2 * H && !all.some((p) => p.side === side && Math.abs(p.y - v) < H + 12);
      for (let d = 0; d < hi - lo; d += 5) {
        if (free(y - d)) return y - d;
        if (free(y + d)) return y + d;
      }
      return y;
    };
    const lanes = { left: [], right: [], center: [] };
    const colors = new Set();

    const drawLink = (l) => {
      const a = pos[l.from];
      const b = pos[l.to];
      if (a === b) return "";
      const hot = l.from === selected || l.to === selected;
      const opposed = l.type === "opposition";
      const label = opposed ? l.label || "מול" : l.label;
      const down = Math.sign(b.y - a.y) || 1;
      let d;
      let at = null; // label position; null = no room, shown in the panel only
      let tone = a.side === "center" ? b.side : a.side;
      if (tone === "center") tone = "right";

      if (a.side === b.side) {
        if (!between(a.side, a.y, b.y)) {
          d = `M${a.x} ${a.y + down * H}L${b.x} ${b.y - down * (H + 7)}`;
          // A long gap leaves space beside the line for other links' labels.
          const far = Math.abs(b.y - a.y) > ROW * 1.2 && a.side !== "center";
          at = [a.x + (far ? (a.side === "left" ? -22 : 22) : 0), (a.y + b.y) / 2 + (far ? 14 : 0)];
        } else {
          // Go around the concepts in between: on the inner side when it is
          // free (there is room for a label), else in an outer lane.
          const lo = Math.min(a.y, b.y);
          const hi = Math.max(a.y, b.y);
          const taken = lanes[a.side].filter((r) => r.lo < hi && r.hi > lo).map((r) => r.lane);
          const inner = a.side !== "center" && !between("center", lo, hi) && !taken.includes(0);
          let lane = inner ? 0 : 1;
          while (taken.includes(lane)) lane++;
          lanes[a.side].push({ lo, hi, lane });
          const out = a.side === "left" ? -1 : 1;
          if (lane === 0) {
            const x = a.x - out * HALF[a.side];
            d = `M${x} ${a.y + down * 8}C${x - out * 24} ${a.y + down * 60} ${x - out * 24} ${b.y - down * 80} ${x + out * 14} ${b.y - down * (H + 7)}`;
            at = [x - out * 16, gapNear(a.side, (lo + hi) / 2, lo, hi)];
          } else {
            const x = a.x + out * HALF[a.side];
            const k = out * Math.min(7 + lane * 6, 19);
            d = `M${x} ${a.y + down * 6}C${x + k} ${a.y + down * 30} ${x + k} ${b.y - down * 30} ${x + out * 7} ${b.y - down * 6}`;
          }
        }
      } else {
        const dir = Math.sign(b.x - a.x);
        const crosses = a.side !== "center" && b.side !== "center";
        if (crosses || Math.abs(a.y - b.y) < 30) {
          d = `M${a.x + dir * HALF[a.side]} ${a.y}L${b.x - dir * (HALF[b.side] + (opposed ? 0 : 7))} ${b.y}`;
          if (crosses) at = [200, (a.y + b.y) / 2];
        } else {
          // Between the center column and a side one.
          const aCenter = a.side === "center";
          const c = aCenter ? a : b;
          const o = aCenter ? b : a;
          const out = o.side === "right" ? 1 : -1;
          const up = Math.sign(c.y - o.y);
          const p = [o.x - out * 34, o.y + up * H];
          const q = [c.x + out * HALF.center, c.y];
          d = aCenter ? `M${q}L${p[0]} ${p[1] + up * 6}` : `M${p}L${q[0] + out * 6} ${q[1]}`;
          at = [(p[0] + q[0]) / 2 + out * 20, (p[1] + q[1]) / 2 + up * 10];
        }
        if (crosses && opposed) {
          const stroke = hot && !paper ? "#ffffff" : P.opposition;
          return (
            `<path d="${d}" stroke="${stroke}" stroke-width="${hot ? 3 : 1.5}" fill="none"/>` +
            `<rect x="${200 - Math.max(15, label.length * 3.6)}" y="${at[1] - 15}" width="${2 * Math.max(15, label.length * 3.6)}" height="30" rx="15" fill="#ffffff" ${paper ? 'stroke="#999999"' : ""}/>` +
            `<text x="200" y="${at[1] + 4}" text-anchor="middle" direction="rtl" font-size="12" font-weight="700" fill="${INK}">${escapeXml(label)}</text>`
          );
        }
      }
      const color = hot ? P.hot[tone] : P.line[tone];
      colors.add(color);
      const boxed = at && at[0] === 200 && a.side !== b.side;
      const textColor = boxed ? INK : P.line[tone];
      return (
        `<path d="${d}" fill="none" stroke="${color}" stroke-width="${hot ? 3 : P.link}"` +
        (l.origin === "note" ? ' stroke-dasharray="5 4"' : "") +
        (opposed ? "" : ` marker-end="url(#arrow-${color.slice(1)})"`) +
        "/>" +
        (at && label
          ? `<text x="${at[0]}" y="${at[1] + 3}" text-anchor="middle" direction="rtl" font-size="11.5" font-weight="${hot ? 700 : 600}" fill="${textColor}" stroke="${boxed ? "#ffffff" : P.bg[tone]}" stroke-width="5" paint-order="stroke">${escapeXml(label)}</text>`
          : "")
      );
    };

    const drawConcept = (c) => {
      const p = pos[c.id];
      const on = c.id === selected;
      const w = HALF[p.side];
      const lines = wrap(c.label, p.side === "center" ? 11 : 15);
      const longest = Math.max(...lines.map((s) => s.length));
      const size = Math.min(p.side === "center" ? 13 : 14.5, lines.length > 2 ? 12 : 99, (w * 2 - 8) / (longest * 0.53));
      const step = lines.length > 2 ? 14 : 18;
      const stroke = on ? P.hot[p.side === "left" ? "left" : "right"] : c.origin === "note" && !paper ? (p.side === "left" ? CREAM : INK) : P.stroke[p.side];
      return (
        `<g class="map-concept" data-concept="${escapeXml(c.id)}" tabindex="0" role="button" aria-pressed="${on}" aria-label="${escapeXml(c.label)}">` +
        `<rect x="${p.x - w}" y="${p.y - H}" width="${2 * w}" height="${2 * H}" rx="7" fill="${P.box[p.side]}" stroke="${stroke}" stroke-width="${on ? 4 : P.border[p.side]}"${c.origin === "note" && !on ? ' stroke-dasharray="5 4"' : ""}/>` +
        lines
          .map((t, i) => `<text x="${p.x}" y="${p.y + 5 + (i - (lines.length - 1) / 2) * step}" text-anchor="middle" direction="rtl" font-size="${size.toFixed(1)}" font-weight="700" fill="${P.text[p.side]}">${escapeXml(t)}</text>`)
          .join("") +
        "</g>"
      );
    };

    const head = (side) =>
      map.columns[side]
        ? `<text x="${X[side]}" y="22" text-anchor="middle" direction="rtl" font-size="19" font-weight="700" fill="${P.line[side]}">${escapeXml(map.columns[side])}</text>`
        : "";
    const links = map.links.map(drawLink).join("");
    const markers = [...colors]
      .map((c) => `<marker id="arrow-${c.slice(1)}" viewBox="0 0 8 8" refX="1" refY="4" markerWidth="8" markerHeight="8" markerUnits="userSpaceOnUse" orient="auto"><path d="M0 0L8 4L0 8z" fill="${c}"/></marker>`)
      .join("");
    return {
      width: 400,
      height,
      svg:
        `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 400 ${height}" font-family="'Segoe UI','Noto Sans Hebrew',Arial,sans-serif">` +
        `<defs>${markers}</defs><rect width="200" height="${height}" fill="${P.bg.left}"/><rect x="200" width="200" height="${height}" fill="${P.bg.right}"/>` +
        head("right") + head("left") + links + map.concepts.map(drawConcept).join("") + "</svg>",
    };
  }

  // ---------- One A4 page ----------
  // A long map is folded into strips side by side (the first on the right),
  // so its text stays readable. A link between strips becomes a numbered
  // badge at both ends, spelled out under the map.
  const GAP = 36;
  const LINE = 19;
  const PAGE = { width: 178, height: 225 }; // mm inside the margins, under a heading

  // The best way to cut the map into this many strips: strips of similar
  // height, and few links cut. Null when there are too few rows.
  function fold(map, strips) {
    const pos = layout(map);
    const byY = map.concepts.slice().sort((a, b) => pos[a.id].y - pos[b.id].y);
    const ys = [...new Set(byY.map((c) => pos[c.id].y))];
    let best = null;
    const tryCuts = (cuts) => {
      const stripOf = (id) => cuts.filter((c) => pos[id].y >= c).length;
      const parts = Array.from({ length: strips }, (_, i) => byY.filter((c) => stripOf(c.id) === i));
      if (parts.some((p) => !p.length)) return;
      const heights = parts.map((p) => pos[p[p.length - 1].id].y - pos[p[0].id].y + TOP + 50);
      const crossing = map.links.filter((l) => stripOf(l.from) !== stripOf(l.to));
      const cost = Math.max(...heights) + crossing.length * 30;
      if (!best || cost < best.cost) best = { cost, parts, crossing, height: Math.max(...heights) };
    };
    const choose = (from, cuts) => {
      if (cuts.length === strips - 1) return tryCuts(cuts);
      for (let i = from; i < ys.length; i++) choose(i + 1, [...cuts, ys[i]]);
    };
    choose(1, []);
    if (!best) return null;
    best.width = strips * 400 + (strips - 1) * GAP;
    best.total = best.height + (best.crossing.length ? 20 + best.crossing.length * LINE : 0);
    best.scale = Math.min(PAGE.width / best.width, PAGE.height / best.total);
    return best;
  }

  // The map for print, Word and Google Docs, in as many strips as give the
  // largest text on the page (a short map stays in one).
  function toPageSvg(map) {
    if (!map.concepts.length) return toSvg(map, { paper: true });
    const options = [1, 2, 3].map((n) => fold(map, n)).filter(Boolean);
    const f = options.reduce((a, b) => (b.scale > a.scale * 1.05 ? b : a));
    const pos = layout(map);
    const out = [];
    f.parts.forEach((part, i) => {
      const x0 = f.width - (i + 1) * 400 - i * GAP;
      const ids = new Set(part.map((c) => c.id));
      const top = pos[part[0].id].y;
      const sub = {
        ...map,
        concepts: part.map((c) => ({ ...c, row: (pos[c.id].y - top) / ROW })),
        links: map.links.filter((l) => ids.has(l.from) && ids.has(l.to)),
      };
      const inner = toSvg(sub, { paper: true });
      out.push(inner.svg.replace("<svg ", `<svg x="${x0}" y="0" width="400" height="${inner.height}" `));
      if (i > 0) out.push(`<path d="M${x0 + 400 + GAP / 2} 10V${f.height - 20}" stroke="#bbbbbb" stroke-width="1"/>`);
      const used = {};
      f.crossing.forEach((l, n) => {
        [l.from, l.to].forEach((id, end) => {
          if (!ids.has(id)) return;
          const p = pos[id];
          const outward = p.side === "left" ? -1 : 1;
          const key = id + end;
          const k = (used[key] = (used[key] || 0) + 1) - 1;
          const bx = x0 + p.x + outward * (HALF[p.side] - 6 - k * 20);
          const by = p.y - top + TOP + (end === 0 ? H : -H);
          const dark = end === 0; // filled where the link leaves, empty where it arrives
          out.push(
            `<circle cx="${bx}" cy="${by}" r="9" fill="${dark ? "#222222" : "#ffffff"}" stroke="#222222" stroke-width="1.2"/>` +
              `<text x="${bx}" y="${by + 4}" text-anchor="middle" font-size="11.5" font-weight="700" fill="${dark ? "#ffffff" : "#222222"}">${n + 1}</text>`
          );
        });
      });
    });
    const name = Object.fromEntries(map.concepts.map((c) => [c.id, c.label]));
    f.crossing.forEach((l, n) => {
      const mid = l.type === "opposition" ? ` ${l.label || "מול"} ` : ` ← ${l.label ? l.label + " ← " : ""}`;
      out.push(`<text x="${f.width - 20}" y="${f.height + 14 + n * LINE}" direction="rtl" text-anchor="start" font-size="13" fill="${INK}"><tspan font-weight="700">${n + 1}.</tspan> ${escapeXml(name[l.from] + mid + name[l.to])}</text>`);
    });
    return {
      width: f.width,
      height: f.total,
      svg: `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${f.width} ${f.total}" font-family="'Segoe UI','Noto Sans Hebrew',Arial,sans-serif">${out.join("")}</svg>`,
    };
  }

  // Word needs a bitmap. Returns { data: Uint8Array, width, height }.
  async function toPng(map) {
    const { svg, width, height } = toPageSvg(map);
    const scale = 3;
    const sized = svg.replace("<svg ", `<svg width="${width * scale}" height="${height * scale}" `);
    const img = new Image();
    img.src = "data:image/svg+xml;charset=utf-8," + encodeURIComponent(sized);
    await img.decode();
    const canvas = document.createElement("canvas");
    canvas.width = width * scale;
    canvas.height = height * scale;
    canvas.getContext("2d").drawImage(img, 0, 0);
    const blob = await new Promise((resolve) => canvas.toBlob(resolve, "image/png"));
    if (!blob) throw new Error("יצירת תמונת המפה נכשלה");
    return { data: new Uint8Array(await blob.arrayBuffer()), width, height };
  }

  // ---------- Text form (print and Word, where nothing can be tapped) ----------
  function hebrewNumber(n) {
    if (n < 1 || n > 499) return String(n);
    const pairs = [[400, "ת"], [300, "ש"], [200, "ר"], [100, "ק"], [90, "צ"], [80, "פ"], [70, "ע"], [60, "ס"], [50, "נ"], [40, "מ"], [30, "ל"], [20, "כ"], [10, "י"], [9, "ט"], [8, "ח"], [7, "ז"], [6, "ו"], [5, "ה"], [4, "ד"], [3, "ג"], [2, "ב"], [1, "א"]];
    let out = "";
    pairs.forEach(([v, ch]) => {
      while (n >= v) {
        out += ch;
        n -= v;
      }
    });
    return out.replace(/יה$/, "טו").replace(/יו$/, "טז");
  }

  // "Likutei Moharan 50:1:3" in the map of "Likutei Moharan 50" -> "א, ג"
  function shortRef(ref, mapRef) {
    const rest = ref.slice(mapRef.length).replace(/^[: ,]+/, "");
    return rest.split(":").map((p) => (/^\d+$/.test(p) ? hebrewNumber(Number(p)) : p)).join(", ");
  }

  // One entry per concept: its name, and the rest of its line of text.
  function outline(map) {
    const name = Object.fromEntries(map.concepts.map((c) => [c.id, c.label]));
    return map.concepts
      .slice()
      .sort((a, b) => a.row - b.row || SIDES.indexOf(a.side) - SIDES.indexOf(b.side))
      .map((c) => ({
        label: c.label,
        rest: outlineRest(
          c.refs.map((r) => shortRef(r, map.ref)).join("; "),
          map.links
            .filter((l) => l.from === c.id)
            .map((l) => (l.type === "opposition" ? `${l.label || "מול"} ${name[l.to]}` : `${l.label || "קשור"} ← ${name[l.to]}`))
        ),
      }));
  }

  function outlineRest(refs, links) {
    return (refs ? ` (${refs})` : "") + (links.length ? ": " + links.join("; ") : "");
  }

  return { FORMAT, VERSION, parse, normalize, splitRef, isWithin, nextRow, list, forSection, conceptsAt, mergeInto, toSvg, toPageSvg, toPng, shortRef, outline };
})();
