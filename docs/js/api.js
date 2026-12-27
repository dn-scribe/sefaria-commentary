// Sefaria API + Google Apps Script export integration.
window.SC = window.SC || {};

SC.Api = (function () {
  const BASE = "https://www.sefaria.org";

  // fetch() rejects with a bare TypeError when offline - give it a message
  // the UI can show as-is.
  async function net(url, opts) {
    try {
      return await fetch(url, opts);
    } catch (e) {
      throw new Error("אין חיבור לאינטרנט");
    }
  }

  // Sefaria sections are immutable enough to keep forever on the device so
  // already-read (or prefetched) text opens offline. IndexedDB, not
  // localStorage: the latter is small and already holds the encrypted
  // app state. Keyed by the ref string used to request it.
  const DB_NAME = "sc-text";
  const STORE = "sections";
  let dbPromise = null;
  function openDb() {
    if (!dbPromise) {
      dbPromise = new Promise((resolve, reject) => {
        if (!window.indexedDB) return reject(new Error("no indexedDB"));
        const req = indexedDB.open(DB_NAME, 1);
        req.onupgradeneeded = () => req.result.createObjectStore(STORE);
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error);
      });
      dbPromise.catch(() => {});
    }
    return dbPromise;
  }
  async function cacheGet(ref) {
    try {
      const db = await openDb();
      return await new Promise((resolve) => {
        const r = db.transaction(STORE).objectStore(STORE).get(ref);
        r.onsuccess = () => resolve(r.result || null);
        r.onerror = () => resolve(null);
      });
    } catch (e) {
      return null;
    }
  }
  async function cachePut(refs, section) {
    try {
      const db = await openDb();
      await new Promise((resolve) => {
        const tx = db.transaction(STORE, "readwrite");
        const store = tx.objectStore(STORE);
        new Set(refs).forEach((r) => r && store.put(section, r));
        tx.oncomplete = () => resolve();
        tx.onerror = () => resolve();
        tx.onabort = () => resolve();
      });
    } catch (e) {
      /* cache is best-effort */
    }
  }

  async function searchTitles(query) {
    if (!query || query.trim().length < 2) return [];
    const res = await net(`${BASE}/api/name/${encodeURIComponent(query.trim())}`);
    if (!res.ok) throw new Error("Sefaria search failed");
    const json = await res.json();
    return (json.completions || []).slice(0, 12);
  }

  async function getIndex(title) {
    const res = await net(`${BASE}/api/index/${encodeURIComponent(title)}`);
    if (!res.ok) throw new Error("Book not found on Sefaria");
    const json = await res.json();
    const bookTitle = json.title || title;
    // A "complex text" (e.g. a book organized into named sections like
    // "Introduction"/"Chapter I" rather than one sequential numbering) has
    // no single top-level ref to fetch - /api/texts/<book title> 400s for
    // those. Walk the schema down to the first leaf section instead.
    const isComplex = json.schema && json.schema.nodes && json.schema.nodes.length > 0;
    const firstRef = isComplex
      ? firstLeafRef(bookTitle, json.schema)
      : await getFirstSectionRef(bookTitle);
    // A second lookup for the Hebrew label of that specific starting
    // section (the book-level response's heRef doesn't match it).
    const firstSection = await getSection(firstRef);
    return {
      title: bookTitle,
      heTitle: json.heTitle || bookTitle,
      firstRef: firstSection.ref,
      firstHeRef: firstSection.heRef,
    };
  }

  function firstLeafRef(bookTitle, schemaNode) {
    const path = [];
    let node = schemaNode;
    while (node.nodes && node.nodes.length) {
      node = node.nodes[0];
      path.push(node.title || node.key);
    }
    return [bookTitle, ...path].join(", ");
  }

  async function getFirstSectionRef(title) {
    const res = await net(
      `${BASE}/api/texts/${encodeURIComponent(title)}?context=0&pad=0&commentary=0`
    );
    if (!res.ok) return title;
    const json = await res.json();
    return json.firstAvailableSectionRef || json.sectionRef || title;
  }

  // Cache-first: a section already on the device is returned without any
  // network call (so reading works offline and is instant).
  async function getSection(ref) {
    const cached = await cacheGet(ref);
    if (cached) return cached;
    const res = await net(
      `${BASE}/api/texts/${encodeURIComponent(ref)}?context=0&pad=0&commentary=0`
    );
    if (!res.ok) throw new Error("Failed to load text from Sefaria");
    const json = await res.json();
    const section = {
      ref: json.ref,
      heRef: json.heRef || json.ref,
      sectionRef: json.sectionRef || json.ref,
      // For a container-level ref (e.g. a whole Part) this drills down to
      // the first actual page to display; for an already-leaf ref it's
      // effectively the same ref (or one level more specific).
      firstAvailableSectionRef: json.firstAvailableSectionRef || json.sectionRef || json.ref,
      next: json.next || null,
      prev: json.prev || null,
      he: normalizeLines(json.he),
      text: normalizeLines(json.text),
      book: json.book || json.indexTitle,
    };
    // Container refs (empty text, only a firstAvailableSectionRef) are kept
    // too - "back to start" looks one up before drilling down.
    await cachePut([ref, section.sectionRef], section);
    return section;
  }

  // Sefaria sometimes nests arrays (e.g. Talmud); flatten one level to plain strings.
  function normalizeLines(value) {
    if (!value) return [];
    if (Array.isArray(value)) {
      return value.map((v) => (Array.isArray(v) ? v.join(" ") : v));
    }
    return [value];
  }

  // Chapter counts for building a chapter picker, e.g. [{length: 50, chapters: [31, 25, ...]}].
  // Only covers the book's default addressing node - multi-part texts with
  // alt-structures (e.g. a Likutei Moharan "Part II") need their own query
  // by that part's own ref (which this same endpoint also accepts).
  async function getShape(title) {
    const res = await net(`${BASE}/api/shape/${encodeURIComponent(title)}`);
    if (!res.ok) throw new Error("שגיאה בטעינת מבנה הפרקים");
    const json = await res.json();
    const item = Array.isArray(json) ? json[0] : json;
    if (!item || !item.length) throw new Error("לא נמצא מבנה פרקים לספר זה");
    return { length: item.length };
  }

  // How many readable sections (reader pages) a book or Part has. Shape
  // entries nest differently per book (numbers, arrays, or per-node objects
  // in complex texts), but every non-zero number is one section. Returns null
  // when Sefaria has no shape for this ref (e.g. a single chapter).
  async function countSections(ref) {
    const res = await net(`${BASE}/api/shape/${encodeURIComponent(ref)}`);
    if (!res.ok) return null;
    const count = (x) => {
      if (typeof x === "number") return x > 0 ? 1 : 0;
      if (Array.isArray(x)) return x.reduce((n, v) => n + count(v), 0);
      return x && x.chapters !== undefined ? count(x.chapters) : 0;
    };
    return count(await res.json()) || null;
  }

  function sefariaUrl(ref) {
    return `${BASE}/${ref.replace(/ /g, "_")}`;
  }

  // Apps Script web apps choke on CORS preflight for JSON content-type,
  // so we send text/plain and parse JSON manually server-side.
  async function callGas(gasUrl, payload) {
    const res = await net(gasUrl, {
      method: "POST",
      headers: { "Content-Type": "text/plain;charset=utf-8" },
      body: JSON.stringify(payload),
    });
    if (!res.ok) throw new Error(`Google script error (${res.status})`);
    const json = await res.json();
    if (json.error) throw new Error(json.error);
    return json;
  }

  async function getCommentary(gasUrl, book) {
    return callGas(gasUrl, { action: "getCommentary", book: { sheetId: book.sheetId } });
  }

  async function getBookList(gasUrl) {
    return callGas(gasUrl, { action: "getBookList" });
  }

  async function setBookList(gasUrl, books, deletedBookIds) {
    return callGas(gasUrl, { action: "setBookList", books, deletedBookIds });
  }

  return {
    searchTitles,
    getIndex,
    getSection,
    getCachedSection: cacheGet,
    getShape,
    countSections,
    sefariaUrl,
    callGas,
    getBookList,
    setBookList,
    getCommentary,
  };
})();
