// Main controller: wires DOM events to Storage/Auth/Api/UI.
window.SC = window.SC || {};

SC.App = (function () {
  const $ = (id) => document.getElementById(id);

  let state = null;
  let currentBook = null;
  let currentSection = null;
  // Sections appended below currentSection via the "עוד" button - a
  // transient view-only extension, not persisted and not reflected in
  // currentRef/currentHeRef. Any real navigation (next/prev/home/open)
  // resets it, so pagination reverts to normal on the following page.
  let extraSections = [];

  function uid() {
    return crypto.randomUUID ? crypto.randomUUID() : String(Date.now()) + Math.random();
  }

  function refSortKey(ref) {
    const m = ref.match(/(\d+)(?:[:.](\d+))?\s*$/);
    if (!m) return [0, 0, ref];
    return [parseInt(m[1], 10), parseInt(m[2] || "0", 10), ref];
  }

  function sortedEntries(bookId) {
    const map = state.commentary[bookId] || {};
    return Object.entries(map)
      .map(([ref, c]) => ({ ref, ...c }))
      .sort((a, b) => {
        const ka = refSortKey(a.ref);
        const kb = refSortKey(b.ref);
        return ka[0] - kb[0] || ka[1] - kb[1] || ka[2].localeCompare(kb[2]);
      });
  }

  async function persist() {
    await SC.Storage.save(state);
  }

  // ---------- Auth ----------
  function initAuth() {
    if (SC.Auth.hasNoPassword()) {
      startNoPassword();
      return;
    }
    updateLockButton();
    const mode = SC.Auth.hasAccount() ? "login" : "create";
    SC.UI.renderAuthMode(mode);
    SC.UI.showScreen("auth");

    $("form-auth").onsubmit = async (e) => {
      e.preventDefault();
      const pass = $("input-passphrase").value;
      const confirm = $("input-passphrase-confirm").value;
      if (mode === "create") {
        if (pass !== confirm) {
          SC.UI.authError("הסיסמאות אינן תואמות");
          return;
        }
        await SC.Auth.createPassphrase(pass);
      } else {
        const ok = await SC.Auth.login(pass);
        if (!ok) {
          SC.UI.authError("סיסמה שגויה");
          return;
        }
      }
      state = await SC.Storage.load();
      updateLockButton();
      await goToBooks();
      syncBookList();
      flushPendingSyncs();
    };
  }

  async function startNoPassword() {
    await SC.Auth.unlockNoPassword();
    state = await SC.Storage.load();
    updateLockButton();
    await goToBooks();
    syncBookList();
    flushPendingSyncs();
  }

  function updateLockButton() {
    $("btn-logout").hidden = SC.Auth.hasNoPassword();
  }

  function logout() {
    SC.Auth.logout();
    state = null;
    currentBook = null;
    initAuth();
  }

  // ---------- Books ----------
  let bookListTab = "active";

  function renderBookListOnly() {
    // Most recently opened first; books never opened yet keep their
    // original (creation) order, after all the ones that have been.
    const showArchived = bookListTab === "archived";
    const sorted = state.books
      .filter((b) => !!b.archived === showArchived)
      .sort((a, b) => (b.lastOpenedAt || 0) - (a.lastOpenedAt || 0));
    SC.UI.renderBooks(
      sorted,
      { onOpen: openBook, onDelete: deleteBook, onRename: renameBook, onToggleArchive: toggleArchiveBook },
      bookListTab,
      state.books.length
    );
    refreshAllOfflineUi();
  }

  async function toggleArchiveBook(book) {
    book.archived = !book.archived;
    book.updatedAt = Date.now();
    await persist();
    renderBookListOnly();
    SC.UI.toast(book.archived ? "הועבר לארכיון" : "שוחזר מהארכיון");
    scheduleBookListSync();
  }

  // Only the display name changes - book.title is the Sefaria lookup key
  // for live books, so it stays as is.
  async function renameBook(book) {
    const name = prompt("שם הספר:", book.heTitle || book.title);
    if (name === null) return;
    const trimmed = name.trim();
    if (!trimmed) {
      SC.UI.toast("שם הספר לא יכול להיות ריק", true);
      return;
    }
    if (trimmed === book.heTitle) return;
    book.heTitle = trimmed;
    book.updatedAt = Date.now();
    await persist();
    renderBookListOnly();
    SC.UI.toast("השם עודכן");
    scheduleBookListSync();
  }

  async function goToBooks() {
    renderBookListOnly();
    SC.UI.showScreen("books");
  }

  let searchDebounce = null;
  function initBookSearch() {
    $("form-add-book").onsubmit = (e) => e.preventDefault();
    $("input-book-search").addEventListener("input", (e) => {
      clearTimeout(searchDebounce);
      const q = e.target.value;
      searchDebounce = setTimeout(async () => {
        if (q.trim().length < 2) {
          SC.UI.renderSearchResults([], () => {});
          return;
        }
        try {
          const results = await SC.Api.searchTitles(q);
          SC.UI.renderSearchResults(results, addBook);
        } catch (err) {
          console.error(err);
        }
      }, 300);
    });

    $("form-add-scope").onsubmit = (e) => {
      e.preventDefault();
      addScopedBook($("input-scope-search").value);
    };

    initScopeChapterPicker();

    $("form-import-custom").onsubmit = async (e) => {
      e.preventDefault();
      const file = $("input-custom-file").files[0];
      if (!file) return;
      await addCustomBook(file);
      $("input-custom-file").value = "";
    };
  }

  let scopeSearchDebounce = null;
  let scopePickedBook = null;
  function initScopeChapterPicker() {
    $("form-scope-book-search").onsubmit = (e) => e.preventDefault();
    $("input-scope-book-search").addEventListener("input", (e) => {
      clearTimeout(scopeSearchDebounce);
      const q = e.target.value;
      $("scope-chapter-picker").hidden = true;
      scopeSearchDebounce = setTimeout(async () => {
        if (q.trim().length < 2) {
          SC.UI.renderSearchResults([], () => {}, "scope-book-results");
          return;
        }
        try {
          const results = await SC.Api.searchTitles(q);
          SC.UI.renderSearchResults(results, pickScopeBook, "scope-book-results");
        } catch (err) {
          console.error(err);
        }
      }, 300);
    });

    $("btn-add-scope-chapter").onclick = () => {
      if (!scopePickedBook) return;
      const chapter = $("input-scope-chapter").value;
      addScopedBook(`${scopePickedBook.title} ${chapter}`);
    };
  }

  async function pickScopeBook(title) {
    try {
      const idx = await SC.Api.getIndex(title);
      const shape = await SC.Api.getShape(idx.title);
      scopePickedBook = idx;
      $("scope-picked-book-name").textContent = idx.heTitle;
      const select = $("input-scope-chapter");
      select.innerHTML = "";
      for (let i = 1; i <= shape.length; i++) {
        const opt = document.createElement("option");
        opt.value = i;
        opt.textContent = i;
        select.appendChild(opt);
      }
      $("scope-chapter-picker").hidden = false;
      $("input-scope-book-search").value = "";
      SC.UI.renderSearchResults([], () => {}, "scope-book-results");
    } catch (err) {
      SC.UI.toast(err.message || "שגיאה בטעינת מבנה הספר", true);
    }
  }

  async function addBook(title) {
    if (state.books.some((b) => b.title === title)) {
      SC.UI.toast("הספר כבר ברשימה");
      return;
    }
    try {
      const idx = await SC.Api.getIndex(title);
      const book = {
        id: uid(),
        title: idx.title,
        heTitle: idx.heTitle,
        scopeRef: null,
        scopeHeRef: null,
        currentRef: idx.firstRef,
        currentHeRef: idx.firstHeRef,
        showEnglish: $("chk-add-with-english").checked,
        lastRef: null,
        sheetId: null,
        sheetUrl: null,
        docId: null,
        docUrl: null,
        exportedRefs: [],
        tags: [],
        lastExportedAt: null,
        createdAt: Date.now(),
        updatedAt: Date.now(),
      };
      state.books.push(book);
      state.commentary[book.id] = {};
      await persist();
      $("input-book-search").value = "";
      SC.UI.renderSearchResults([], () => {});
      await goToBooks();
      SC.UI.toast(`נוסף: ${book.heTitle}`);
      scheduleBookListSync();
      prefetchNewBook(book, $("select-add-download").value);
    } catch (err) {
      SC.UI.toast(err.message || "שגיאה בהוספת הספר", true);
    }
  }

  // A scoped book pins navigation and export to one sub-part of a book
  // (e.g. a single chapter or Part), instead of the whole thing.
  async function addScopedBook(query) {
    query = query.trim();
    if (!query) return;
    try {
      const section = await SC.Api.getSection(query);
      if (state.books.some((b) => b.scopeRef === section.ref)) {
        SC.UI.toast("הטווח הזה כבר ברשימה");
        return;
      }
      const idx = await SC.Api.getIndex(section.book);
      // section.heRef is the Hebrew label of the query itself; if that query
      // was a container (e.g. a whole Part), the actual starting section is
      // more specific and needs its own lookup for an accurate label.
      const startHeRef =
        section.firstAvailableSectionRef === section.ref
          ? section.heRef
          : (await SC.Api.getSection(section.firstAvailableSectionRef)).heRef;
      const book = {
        id: uid(),
        title: idx.title,
        heTitle: idx.heTitle,
        scopeRef: section.ref,
        scopeHeRef: section.heRef,
        currentRef: section.firstAvailableSectionRef,
        currentHeRef: startHeRef,
        showEnglish: $("chk-add-with-english").checked,
        lastRef: null,
        sheetId: null,
        sheetUrl: null,
        docId: null,
        docUrl: null,
        exportedRefs: [],
        tags: [],
        lastExportedAt: null,
        createdAt: Date.now(),
        updatedAt: Date.now(),
      };
      state.books.push(book);
      state.commentary[book.id] = {};
      await persist();
      $("input-scope-search").value = "";
      await goToBooks();
      SC.UI.toast(`נוסף: ${book.heTitle} — ${book.scopeHeRef}`);
      scheduleBookListSync();
      prefetchNewBook(book, $("select-add-download").value);
    } catch (err) {
      SC.UI.toast(err.message || "לא ניתן לפענח את ההפניה הזו בספריא", true);
    }
  }

  // A book that isn't on Sefaria at all - its full text lives in the book
  // record itself (customContent), not fetched live. Everything else
  // (commentary, navigation, export, cross-device sync) reuses the same
  // machinery as a Sefaria book; only how a "section" is produced differs.
  async function addCustomBook(file) {
    try {
      const text = await file.text();
      const fallbackTitle = file.name.replace(/\.(md|txt)$/i, "");
      const parsed = SC.CustomBook.parseMarkdown(text, fallbackTitle);
      if (!parsed.chapters.length) {
        SC.UI.toast('לא נמצאו פרקים בקובץ - ודאו שהפרקים מסומנים כ-"## פרק..." ', true);
        return;
      }
      const book = {
        id: uid(),
        source: "custom",
        title: parsed.title,
        heTitle: parsed.title,
        scopeRef: null,
        scopeHeRef: null,
        customContent: parsed,
        currentChapterIndex: 0,
        currentRef: null,
        currentHeRef: parsed.chapters[0].title,
        lastRef: null,
        sheetId: null,
        sheetUrl: null,
        docId: null,
        docUrl: null,
        exportedRefs: [],
        tags: [],
        lastExportedAt: null,
        createdAt: Date.now(),
        updatedAt: Date.now(),
      };
      state.books.push(book);
      state.commentary[book.id] = {};
      await persist();
      await goToBooks();
      SC.UI.toast(`יובא: ${book.heTitle} (${parsed.chapters.length} פרקים, ${parsed.chapters.reduce((n, c) => n + c.paragraphs.length, 0)} פסקאות)`);
      scheduleBookListSync();
    } catch (err) {
      SC.UI.toast(err.message || "שגיאה בייבוא הקובץ", true);
    }
  }

  // Produces the same shape SC.Api.getSection returns, so the reader/UI
  // code never needs to know a book's text isn't coming from Sefaria.
  function customChapterToSection(book, chapterIndex) {
    const chapters = book.customContent.chapters;
    const chapter = chapters[chapterIndex];
    const ref = `custom:${book.id}:${chapterIndex}`;
    return {
      ref,
      heRef: chapter.title,
      sectionRef: ref,
      chapterIndex,
      next: chapterIndex < chapters.length - 1 ? `custom:${book.id}:${chapterIndex + 1}` : null,
      prev: chapterIndex > 0 ? `custom:${book.id}:${chapterIndex - 1}` : null,
      he: chapter.paragraphs.map((p) => `${p.letter}. ${p.text}`),
      text: [],
      book: book.title,
    };
  }

  // "custom:<bookId>:<chapterIndex>:<n>" (n = paragraph position, 1-based) -
  // pulls out where in customContent a given row's ref points, regardless of
  // whether that row is on the current section or one appended via "עוד".
  function parseCustomParagraphRef(ref) {
    const parts = ref.split(":");
    return { chapterIndex: parseInt(parts[2], 10), paragraphIndex: parseInt(parts[3], 10) - 1 };
  }

  // Re-derives currentSection/extraSections from customContent after an
  // edit to a custom book's source text, so the reader shows the new text
  // without a real navigation (which would drop any "עוד"-appended pages).
  function refreshCustomSections() {
    if (currentBook.source !== "custom") return;
    currentSection = customChapterToSection(currentBook, currentSection.chapterIndex);
    extraSections = extraSections.map((s) => customChapterToSection(currentBook, s.chapterIndex));
  }

  // Prefix match on a canonical ref, requiring a word boundary (":" or " ")
  // so "Likutei Moharan 5" never matches "Likutei Moharan 56".
  function isWithinScope(ref, scopeRef) {
    if (!scopeRef) return true;
    return ref === scopeRef || ref.startsWith(scopeRef + ":") || ref.startsWith(scopeRef + " ");
  }

  async function deleteBook(book) {
    if (!confirm(`למחוק את "${book.heTitle}"? הפעולה תמחק גם את הפרשנות שנשמרה מקומית.`)) return;
    if (state.settings.gasUrl && (book.sheetId || book.docId)) {
      try {
        await SC.Api.callGas(state.settings.gasUrl, {
          action: "deleteBook",
          book: { sheetId: book.sheetId, docId: book.docId },
        });
      } catch (err) {
        console.warn("Remote delete failed", err);
        SC.UI.toast("מחיקה מ-Google נכשלה, ממשיך במחיקה מקומית", true);
      }
    }
    state.books = state.books.filter((b) => b.id !== book.id);
    delete state.commentary[book.id];
    if (state.commentaryDeleted) delete state.commentaryDeleted[book.id];
    if (state.pendingSheetSync) delete state.pendingSheetSync[book.id];
    state.deletedBookIds[book.id] = Date.now();
    await persist();
    await goToBooks();
    scheduleBookListSync();
  }

  // ---------- Reader ----------
  async function openBook(book) {
    currentBook = book;
    try {
      currentSection =
        book.source === "custom"
          ? customChapterToSection(book, book.currentChapterIndex || 0)
          : await SC.Api.getSection(book.currentRef || book.title);
      extraSections = [];
      renderCurrentSection();
      window.scrollTo(0, 0);
      SC.UI.showScreen("reader");
    } catch (err) {
      SC.UI.toast(err.message || "שגיאה בטעינת הטקסט", true);
      return;
    }
    book.lastOpenedAt = Date.now();
    book.updatedAt = Date.now();
    await persist();
    scheduleBookListSync();
    // Local storage is per-device; the Sheet (written on every save) is the
    // durable cross-device copy. Pull it back on open so commentary written
    // elsewhere shows up here too - render first so opening never blocks on it.
    // A book first seen via the book list can lack the sheet link if the other
    // device created the sheet after this one last synced - fetch it now.
    if (state.settings.gasUrl && !book.sheetId) {
      await syncBookList();
      book = state.books.find((b) => b.id === book.id) || book;
    }
    const changed = await pullCommentary(book);
    if (changed && currentBook === book) renderCurrentSectionPreservingScroll();
  }

  async function pullCommentary(book) {
    if (!state.settings.gasUrl || !book.sheetId) return false;
    try {
      const res = await SC.Api.getCommentary(state.settings.gasUrl, book);
      const changed = mergeRemoteCommentary(book.id, res.entries || []);
      if (changed) await persist();
      return changed;
    } catch (err) {
      console.warn("Commentary pull failed", err);
      return false;
    }
  }

  // Merges the Sheet's rows into local commentary, per paragraph, newest
  // updatedAt wins - so edits made offline on different devices combine
  // (different paragraphs: both kept; same paragraph: the later edit wins).
  // The Sheet has no "deleted" column, so a deletion travels as a row whose
  // title/text/tags are all empty ("tombstone"); a newer tombstone removes
  // the local comment, a newer edit revives it. Returns true if local changed.
  const TOMBSTONE_TTL = 90 * 24 * 3600 * 1000;
  function mergeRemoteCommentary(bookId, remoteEntries) {
    const local = (state.commentary[bookId] = state.commentary[bookId] || {});
    state.commentaryDeleted = state.commentaryDeleted || {};
    const tombs = (state.commentaryDeleted[bookId] = state.commentaryDeleted[bookId] || {});
    let changed = false;
    remoteEntries.forEach((e) => {
      const remoteTs = e.updatedAt || 0;
      const existing = local[e.ref];
      const localTs = Math.max(existing ? existing.updatedAt || 0 : 0, tombs[e.ref] || 0);
      if (remoteTs <= localTs) return;
      const isTomb = !e.title && !e.text && !(e.tags && e.tags.length);
      if (isTomb) {
        delete local[e.ref];
        tombs[e.ref] = remoteTs;
      } else {
        local[e.ref] = {
          title: e.title,
          text: e.text,
          heText: e.heText || existing?.heText || "",
          enText: e.enText || existing?.enText || "",
          tags: e.tags && e.tags.length ? e.tags : existing?.tags || [],
          updatedAt: remoteTs,
        };
        delete tombs[e.ref];
      }
      changed = true;
    });
    const cutoff = Date.now() - TOMBSTONE_TTL;
    Object.keys(tombs).forEach((ref) => {
      if (tombs[ref] < cutoff) delete tombs[ref];
    });
    return changed;
  }

  function renderCurrentSection() {
    SC.UI.renderReader(currentBook, currentSection, state.commentary[currentBook.id] || {}, extraSections);
    if (currentBook.scopeRef) {
      if (currentSection.next && !isWithinScope(currentSection.next, currentBook.scopeRef)) {
        document.querySelectorAll(".btn-next-section").forEach((b) => (b.disabled = true));
      }
      if (currentSection.prev && !isWithinScope(currentSection.prev, currentBook.scopeRef)) {
        document.querySelectorAll(".btn-prev-section").forEach((b) => (b.disabled = true));
      }
    }
    const lastSection = extraSections.length ? extraSections[extraSections.length - 1] : currentSection;
    if (lastSection.next && currentBook.scopeRef && !isWithinScope(lastSection.next, currentBook.scopeRef)) {
      document.querySelectorAll(".btn-load-more").forEach((b) => (b.disabled = true));
    }
    // A custom book isn't a single Sefaria ref, so there's nothing for this
    // button to open - hide it rather than link somewhere wrong.
    $("btn-open-sefaria").hidden = currentBook.source === "custom";
    // Maps point at Sefaria refs, which a custom book doesn't have.
    $("btn-open-map").hidden = currentBook.source === "custom";
    $("btn-open-sefaria").onclick = () => window.open(SC.Api.sefariaUrl(currentSection.ref), "_blank");
    updateExportLink();
    ensureOfflineAhead(currentBook, currentSection);
    $("reader-offline").dataset.bookId = currentBook.id;
    updateOfflineBox($("reader-offline"), currentBook);
  }

  // ---------- Offline text cache ----------
  // Sefaria text is kept on the device (IndexedDB, see api.js) so a book can
  // be read offline. Rolling window: when fewer than OFFLINE_REFILL cached
  // sections remain ahead of the reader, fetch the next OFFLINE_BATCH. A new
  // book therefore gets its first 50 sections; reading on to ~the 40th pulls
  // the next 50. Custom books carry their text in the book record already.
  const OFFLINE_BATCH = 50;
  const OFFLINE_REFILL = 10;
  const offlineBusy = {};
  const offlineChecked = {};
  const offlineStartDone = {};

  // "להתחלה" (go home) needs the book's first section offline too -
  // independent of where the reader is. Cache-first, so cheap once done.
  async function cacheBookStart(book) {
    if (offlineStartDone[book.id]) return;
    try {
      const start = await SC.Api.getSection(book.scopeRef || book.title);
      await SC.Api.getSection(start.firstAvailableSectionRef);
      offlineStartDone[book.id] = true;
    } catch (e) {
      /* best-effort, retried on the next navigation */
    }
  }

  async function ensureOfflineAhead(book, section, announce) {
    if (!book || book.source === "custom" || !section) return;
    if (offlineBusy[book.id] || !navigator.onLine) return;
    const key = section.sectionRef;
    if (offlineChecked[book.id] === key && !announce) return;
    offlineChecked[book.id] = key;
    offlineBusy[book.id] = true;
    try {
      await cacheBookStart(book);
      // Walk the already-cached chain after the current section.
      let ahead = 0;
      let last = section;
      while (ahead <= OFFLINE_REFILL) {
        if (!last.next || !isWithinScope(last.next, book.scopeRef)) return; // end of book/scope
        const cached = await SC.Api.getCachedSection(last.next);
        if (!cached) break;
        last = cached;
        ahead++;
      }
      if (ahead > OFFLINE_REFILL) return; // plenty cached ahead
      let fetched = 0;
      while (fetched < OFFLINE_BATCH && last.next && isWithinScope(last.next, book.scopeRef)) {
        try {
          last = await SC.Api.getSection(last.next);
        } catch (e) {
          break; // offline/rate-limited: resume on the next navigation
        }
        fetched++;
      }
      if (fetched > 0 && announce) {
        SC.UI.toast(`נשמרו ${fetched} קטעים לקריאה ללא חיבור לאינטרנט`);
      }
    } finally {
      offlineBusy[book.id] = false;
      refreshOfflineUi(book);
    }
  }

  // ---------- Offline status + manual download ----------
  // Status is derived from what is actually in the text cache, walking the
  // next/prev chain from the book's current section.
  const STATUS_WALK_CAP = 3000;
  const downloading = {}; // bookId -> { count, stop }

  async function offlineStatus(book) {
    if (book.source === "custom") return { custom: true };
    const cur = await SC.Api.getCachedSection(book.currentRef || book.title);
    if (!cur) return { cached: false };
    async function walk(dir) {
      let n = 0;
      let s = cur;
      while (n < STATUS_WALK_CAP) {
        if (!s[dir] || !isWithinScope(s[dir], book.scopeRef)) return { n, reached: true };
        const c = await SC.Api.getCachedSection(s[dir]);
        if (!c) return { n, reached: false };
        s = c;
        n++;
      }
      return { n, reached: false };
    }
    const f = await walk("next");
    const b = await walk("prev");
    return { cached: true, ahead: f.n, toEnd: f.reached, behind: b.n, toStart: b.reached, full: f.reached && b.reached };
  }

  function offlineStatusText(st, dl) {
    if (dl) return `מוריד... ${dl.count} קטעים הורדו`;
    if (st.custom) return "ספר מקומי - כל הטקסט שמור במכשיר";
    if (!st.cached) return "לא הורד לשימוש ללא חיבור";
    if (st.full) return "✔ הספר כולו הורד";
    let t;
    if (st.toEnd) t = `✔ הורד עד סוף הספר (${st.ahead} קטעים קדימה)`;
    else if (st.ahead > 0) t = `הורדו ${st.ahead} קטעים קדימה`;
    else t = "הורד רק הקטע הנוכחי";
    if (st.behind > 0 && !st.toStart) t += ` · ${st.behind} אחורה`;
    return t;
  }

  async function updateOfflineBox(box, book) {
    if (!box || !book) return;
    const dl = downloading[book.id];
    const st = await offlineStatus(book);
    if (box.dataset.bookId !== book.id) return; // box was reused for another book meanwhile
    box.querySelector(".offline-text").textContent = offlineStatusText(st, dl);
    const canDl = !st.custom && !st.full && !dl;
    const batch = box.querySelector(".btn-dl-batch");
    const full = box.querySelector(".btn-dl-full");
    batch.hidden = !canDl || !!st.toEnd;
    full.hidden = !canDl;
    batch.disabled = full.disabled = !navigator.onLine;
    box.querySelector(".btn-dl-stop").hidden = !dl;
  }

  function refreshOfflineUi(book) {
    if (!book) return;
    document.querySelectorAll(".offline-box").forEach((box) => {
      if (box.dataset.bookId === book.id) updateOfflineBox(box, book);
    });
  }

  function refreshAllOfflineUi() {
    document.querySelectorAll(".offline-box").forEach((box) => {
      const book = state && state.books.find((b) => b.id === box.dataset.bookId);
      if (book) updateOfflineBox(box, book);
    });
  }

  // mode "batch": the next OFFLINE_BATCH sections not yet on the device;
  // "full": everything from the current section to the end, then back to the start.
  async function downloadOffline(book, mode) {
    if (!book || book.source === "custom") return;
    if (downloading[book.id] || offlineBusy[book.id]) {
      SC.UI.toast("הורדה כבר מתבצעת");
      return;
    }
    if (!navigator.onLine) {
      SC.UI.toast("אין חיבור לאינטרנט", true);
      return;
    }
    const dl = { count: 0, stop: false };
    downloading[book.id] = dl;
    offlineBusy[book.id] = true;
    refreshOfflineUi(book);
    let error = null;
    async function walk(from, dir, limit) {
      let s = from;
      let fetched = 0;
      while (s[dir] && isWithinScope(s[dir], book.scopeRef) && !dl.stop) {
        const had = await SC.Api.getCachedSection(s[dir]);
        if (!had && fetched >= limit) break;
        s = had || (await SC.Api.getSection(s[dir]));
        if (!had) {
          fetched++;
          dl.count++;
          if (dl.count % 5 === 0) refreshOfflineUi(book);
        }
      }
    }
    try {
      const cur = await SC.Api.getSection(book.currentRef || book.title);
      if (mode === "full") await cacheBookStart(book);
      await walk(cur, "next", mode === "full" ? Infinity : OFFLINE_BATCH);
      if (mode === "full") await walk(cur, "prev", Infinity);
    } catch (e) {
      error = e;
    } finally {
      delete downloading[book.id];
      offlineBusy[book.id] = false;
      refreshOfflineUi(book);
    }
    if (error) SC.UI.toast(error.message || "ההורדה נכשלה", true);
    else if (dl.stop) SC.UI.toast(`ההורדה נעצרה (${dl.count} קטעים)`);
    else SC.UI.toast(dl.count ? `הורדה הסתיימה: ${dl.count} קטעים` : "הכול כבר הורד");
  }

  // After adding a Sefaria book: download it in the background, as chosen in
  // the add form. "auto" takes the whole text when the book is short, and only
  // the first sections otherwise (also when its length can't be determined).
  const SHORT_BOOK_SECTIONS = 200;
  async function prefetchNewBook(book, choice) {
    try {
      let full = choice === "full";
      if (choice === "auto") {
        const count = await SC.Api.countSections(book.scopeRef || book.title).catch(() => null);
        full = count !== null && count <= SHORT_BOOK_SECTIONS;
      }
      if (full) {
        await downloadOffline(book, "full");
        return;
      }
      const section = await SC.Api.getSection(book.currentRef);
      ensureOfflineAhead(book, section, true);
    } catch (e) {
      /* best-effort */
    }
  }

  function initOffline() {
    const banner = $("offline-banner");
    const update = () => {
      banner.hidden = navigator.onLine;
      refreshAllOfflineUi();
    };
    update();
    window.addEventListener("offline", update);

    document.addEventListener("click", (e) => {
      const box = e.target.closest && e.target.closest(".offline-box");
      if (!box || !state) return;
      const book = state.books.find((b) => b.id === box.dataset.bookId);
      if (!book) return;
      if (e.target.classList.contains("btn-dl-batch")) downloadOffline(book, "batch");
      else if (e.target.classList.contains("btn-dl-full")) downloadOffline(book, "full");
      else if (e.target.classList.contains("btn-dl-stop") && downloading[book.id]) downloading[book.id].stop = true;
    });
    window.addEventListener("online", () => {
      update();
      // Anything written while offline reaches the Sheet / book list now.
      if (!state) return;
      syncBookList();
      flushPendingSyncs();
      if (currentBook && $("screen-reader").classList.contains("active")) {
        ensureOfflineAhead(currentBook, currentSection);
      }
    });

    if ("serviceWorker" in navigator) {
      const hadController = !!navigator.serviceWorker.controller;
      navigator.serviceWorker.register("sw.js", { updateViaCache: "none" }).catch((e) => console.warn("SW registration failed", e));
      // A new version took over: tell the user, since open pages keep running old code.
      let reloaded = false;
      navigator.serviceWorker.addEventListener("controllerchange", () => {
        if (!hadController || reloaded) return;
        reloaded = true;
        SC.UI.toast("גרסה חדשה הותקנה - רעננו את העמוד");
      });
    }
  }

  // Rebuilding #reader-content (innerHTML="" then re-appending every row)
  // makes the browser clamp/drift the scroll position on its own, even with
  // no explicit scrollTo call - so for edits that shouldn't move the page
  // (save/cancel/delete), capture and re-assert the position rather than
  // just avoiding a reset.
  function renderCurrentSectionPreservingScroll() {
    const y = window.scrollY;
    renderCurrentSection();
    window.scrollTo(0, y);
  }

  async function goSection(direction) {
    if (currentBook.source === "custom") {
      const chapters = currentBook.customContent.chapters;
      const curIdx = currentBook.currentChapterIndex || 0;
      const nextIdx = direction === "next" ? curIdx + 1 : curIdx - 1;
      if (nextIdx < 0 || nextIdx >= chapters.length) return;
      if (direction === "next") currentBook.lastRef = currentSection.heRef;
      currentBook.currentChapterIndex = nextIdx;
      currentBook.currentHeRef = chapters[nextIdx].title;
      currentBook.updatedAt = Date.now();
      currentSection = customChapterToSection(currentBook, nextIdx);
      extraSections = [];
      await persist();
      renderCurrentSection();
      window.scrollTo(0, 0);
      scheduleBookListSync();
      return;
    }

    const ref = direction === "next" ? currentSection.next : currentSection.prev;
    if (!ref || !isWithinScope(ref, currentBook.scopeRef)) return;
    try {
      const section = await SC.Api.getSection(ref);
      if (direction === "next") {
        currentBook.lastRef = currentSection.sectionRef;
      }
      currentBook.currentRef = section.sectionRef;
      currentBook.currentHeRef = section.heRef;
      currentBook.updatedAt = Date.now();
      currentSection = section;
      extraSections = [];
      await persist();
      renderCurrentSection();
      window.scrollTo(0, 0);
      scheduleBookListSync();
    } catch (err) {
      SC.UI.toast(err.message || "שגיאה בטעינת הטקסט", true);
    }
  }

  // Appends the next section below the current one instead of replacing it
  // (the "עוד" button) - for editing across a spot where the app's paging
  // splits the text awkwardly and both parts need to be visible together.
  // Purely a view: not persisted, and any real navigation drops it.
  async function loadMoreSection() {
    const last = extraSections.length ? extraSections[extraSections.length - 1] : currentSection;
    if (!last.next) return;

    if (currentBook.source === "custom") {
      const chapters = currentBook.customContent.chapters;
      const nextIdx = (currentBook.currentChapterIndex || 0) + extraSections.length + 1;
      if (nextIdx >= chapters.length) return;
      extraSections.push(customChapterToSection(currentBook, nextIdx));
      renderCurrentSectionPreservingScroll();
      return;
    }

    if (!isWithinScope(last.next, currentBook.scopeRef)) return;
    try {
      const section = await SC.Api.getSection(last.next);
      extraSections.push(section);
      renderCurrentSectionPreservingScroll();
    } catch (err) {
      SC.UI.toast(err.message || "שגיאה בטעינת הטקסט", true);
    }
  }

  // Jumps back to the very first section/chapter of the book (or of the
  // scope, for a scoped book) - not just one step back like "prev".
  async function goHome() {
    if (currentBook.source === "custom") {
      if ((currentBook.currentChapterIndex || 0) === 0) {
        window.scrollTo(0, 0);
        return;
      }
      currentBook.lastRef = currentSection.heRef;
      currentBook.currentChapterIndex = 0;
      currentBook.currentHeRef = currentBook.customContent.chapters[0].title;
      currentBook.updatedAt = Date.now();
      currentSection = customChapterToSection(currentBook, 0);
      extraSections = [];
      await persist();
      renderCurrentSection();
      window.scrollTo(0, 0);
      scheduleBookListSync();
      return;
    }
    try {
      const start = await SC.Api.getSection(currentBook.scopeRef || currentBook.title);
      const section = await SC.Api.getSection(start.firstAvailableSectionRef);
      currentBook.lastRef = currentSection.sectionRef;
      currentBook.currentRef = section.sectionRef;
      currentBook.currentHeRef = section.heRef;
      currentBook.updatedAt = Date.now();
      currentSection = section;
      extraSections = [];
      await persist();
      renderCurrentSection();
      window.scrollTo(0, 0);
      scheduleBookListSync();
    } catch (err) {
      SC.UI.toast(err.message || "שגיאה בטעינת הטקסט", true);
    }
  }

  function initReaderEvents() {
    $("btn-back-to-books").onclick = goToBooks;
    document.querySelectorAll(".btn-prev-section").forEach((b) => (b.onclick = () => goSection("prev")));
    document.querySelectorAll(".btn-next-section").forEach((b) => (b.onclick = () => goSection("next")));
    document.querySelectorAll(".btn-load-more").forEach((b) => (b.onclick = () => loadMoreSection()));
    $("btn-home-section").onclick = goHome;
    document.querySelectorAll(".tab-btn").forEach((b) => {
      b.onclick = () => {
        bookListTab = b.dataset.tab;
        renderBookListOnly();
      };
    });

    // Tapping a word in an editing textarea (source text or comment) moves
    // the caret to the beginning of that word (double tap: the end). Range selections are left alone.
    $("reader-content").addEventListener("click", (e) => {
      const ta = e.target;
      if (!ta.matches || !ta.matches(".source-text-input, .commentary-text-input")) return;
      if (ta.selectionStart !== ta.selectionEnd) return;
      const pos = ta.selectionStart;
      const text = ta.value;
      if (/\s/.test(text.charAt(pos)) && (pos === 0 || /\s/.test(text.charAt(pos - 1)))) return;
      let start = pos;
      while (start > 0 && !/\s/.test(text.charAt(start - 1))) start--;
      ta.setSelectionRange(start, start);
    });

    // Double tap selects the word natively; collapse the caret to its end.
    $("reader-content").addEventListener("dblclick", (e) => {
      const ta = e.target;
      if (!ta.matches || !ta.matches(".source-text-input, .commentary-text-input")) return;
      setTimeout(() => {
        const text = ta.value;
        let end = ta.selectionEnd;
        while (end > ta.selectionStart && /\s/.test(text.charAt(end - 1))) end--;
        ta.setSelectionRange(end, end);
      }, 0);
    });

    $("reader-content").addEventListener("click", (e) => {
      const row = e.target.closest(".verse-row");
      if (!row) return;

      if (
        e.target.classList.contains("btn-add-title") ||
        e.target.classList.contains("btn-edit-title") ||
        e.target.classList.contains("btn-add-comment") ||
        e.target.classList.contains("btn-edit-comment")
      ) {
        enterEditMode(row, e.target.classList.contains("btn-add-title") || e.target.classList.contains("btn-edit-title"));
      } else if (e.target.classList.contains("btn-cancel-comment")) {
        renderCurrentSectionPreservingScroll();
      } else if (e.target.classList.contains("btn-delete-comment")) {
        deleteComment(row.dataset.ref);
      } else if (e.target.classList.contains("tag-chip-remove")) {
        e.target.closest(".tag-chip").remove();
      } else if (
        e.target.classList.contains("btn-edit-source") ||
        (e.target.classList.contains("verse-he") &&
          row.querySelector(".btn-edit-source") &&
          !window.getSelection().toString())
      ) {
        enterSourceEditMode(row);
      } else if (e.target.classList.contains("btn-cancel-source")) {
        renderCurrentSectionPreservingScroll();
      } else if (e.target.classList.contains("btn-save-source")) {
        const text = row.querySelector(".source-text-input").value.trim();
        saveSourceText(row.dataset.ref, text);
      }
    });

    $("reader-content").addEventListener("click", (e) => {
      const chip = e.target.closest(".concept-chip");
      if (!chip) return;
      const map = SC.ConceptMap.forSection(currentBook, chip.closest(".verse-row").dataset.ref);
      if (map) openMap(map.ref, chip.dataset.concept);
    });

    $("reader-content").addEventListener("change", (e) => {
      if (!e.target.classList.contains("tag-select")) return;
      const row = e.target.closest(".verse-row");
      const select = e.target;
      const value = select.value;
      select.value = "";
      if (!value) return;
      if (value === "__new__") {
        const name = (prompt("שם התגית החדשה:") || "").trim();
        if (!name) return;
        addTagToBook(name);
        addTagChip(row, name);
      } else {
        addTagChip(row, value);
      }
    });

    $("reader-content").addEventListener("submit", (e) => {
      const row = e.target.closest(".verse-row");
      if (!row) return;
      e.preventDefault();
      const title = row.querySelector(".commentary-title-input").value.trim();
      const text = row.querySelector(".commentary-text-input").value.trim();
      const heText = row.querySelector(".verse-he").textContent;
      const enEl = row.querySelector(".verse-en");
      const tags = Array.from(row.querySelectorAll(".tag-chip-list .tag-chip")).map((el) => el.dataset.tag);
      saveComment(row.dataset.ref, { title, text, heText, enText: enEl ? enEl.textContent : "", tags });
    });
  }

  // Adds a tag to the row's in-progress chip list (no duplicates). Existing
  // chips are already in the DOM from the server-rendered template; this only
  // handles chips added interactively during this edit session.
  function addTagChip(row, tag) {
    const list = row.querySelector(".tag-chip-list");
    if (Array.from(list.children).some((c) => c.dataset.tag === tag)) return;
    const chip = document.createElement("span");
    chip.className = "tag-chip";
    chip.dataset.tag = tag;
    const label = document.createElement("span");
    label.textContent = tag;
    const removeBtn = document.createElement("button");
    removeBtn.type = "button";
    removeBtn.className = "tag-chip-remove";
    removeBtn.textContent = "×";
    chip.appendChild(label);
    chip.appendChild(removeBtn);
    list.appendChild(chip);
  }

  // Adds a new tag to the book's tag list (available to every paragraph in
  // this book) and reflects it into every tag-select on the current page
  // immediately, without a full re-render.
  function addTagToBook(tag) {
    currentBook.tags = currentBook.tags || [];
    if (currentBook.tags.includes(tag)) return;
    currentBook.tags.push(tag);
    currentBook.updatedAt = Date.now();
    persist();
    scheduleBookListSync();
    document.querySelectorAll(".tag-select").forEach((select) => {
      const opt = document.createElement("option");
      opt.value = tag;
      opt.textContent = tag;
      select.insertBefore(opt, select.lastElementChild);
    });
  }

  function enterEditMode(row, focusTitle) {
    row.querySelector(".title-view").hidden = true;
    row.querySelector(".btn-add-title").hidden = true;
    row.querySelector(".commentary-title-input").hidden = false;

    row.querySelector(".commentary-view").hidden = true;
    row.querySelector(".btn-add-comment").hidden = true;
    row.querySelector(".commentary-text-input").hidden = false;
    row.querySelector(".tag-editor").hidden = false;
    row.querySelector(".commentary-save-actions").hidden = false;

    const target = focusTitle
      ? row.querySelector(".commentary-title-input")
      : row.querySelector(".commentary-text-input");
    target.focus();
  }

  async function saveComment(ref, data) {
    if (!data.text && !data.title) {
      await deleteComment(ref);
      return;
    }
    const bookId = currentBook.id;
    state.commentary[bookId] = state.commentary[bookId] || {};
    state.commentary[bookId][ref] = { ...data, updatedAt: Date.now() };
    if (state.commentaryDeleted && state.commentaryDeleted[bookId]) delete state.commentaryDeleted[bookId][ref];
    markSheetDirty(bookId);
    await persist();
    renderCurrentSectionPreservingScroll();
    SC.UI.toast("נשמר");
    syncToSheet();
  }

  async function deleteComment(ref) {
    const bookId = currentBook.id;
    if (state.commentary[bookId]) delete state.commentary[bookId][ref];
    state.commentaryDeleted = state.commentaryDeleted || {};
    (state.commentaryDeleted[bookId] = state.commentaryDeleted[bookId] || {})[ref] = Date.now();
    markSheetDirty(bookId);
    await persist();
    renderCurrentSectionPreservingScroll();
    SC.UI.toast("נמחק");
    syncToSheet();
  }

  function enterSourceEditMode(row) {
    row.querySelector(".verse-he").hidden = true;
    row.querySelector(".btn-edit-source").hidden = true;
    row.querySelector(".source-text-input").hidden = false;
    row.querySelector(".source-edit-actions").hidden = false;
    row.querySelector(".source-text-input").focus();
  }

  // Edits a custom book's own source paragraph text (only ever applies to
  // source === "custom" books - the row's edit-source control only exists
  // for those to begin with). Commentary on the same ref is untouched.
  async function saveSourceText(ref, text) {
    if (!text) {
      SC.UI.toast("הטקסט לא יכול להיות ריק", true);
      return;
    }
    const { chapterIndex, paragraphIndex } = parseCustomParagraphRef(ref);
    const para = currentBook.customContent.chapters[chapterIndex].paragraphs[paragraphIndex];
    para.text = text;
    // Per-paragraph stamp so book-list sync can merge edits from different
    // devices (see mergeCustomContent) instead of one device's copy winning.
    para.editedAt = Date.now();
    currentBook.updatedAt = Date.now();
    await persist();
    refreshCustomSections();
    renderCurrentSectionPreservingScroll();
    SC.UI.toast("נשמר");
    scheduleBookListSync();
  }

  // ---------- Concept map screen ----------
  // The open map is always looked up in currentBook by its ref, since a sync
  // can replace the book object while the screen is open.
  let mapRef = null;
  let mapSelected = null;

  function currentMap() {
    const m = mapRef && currentBook && (currentBook.conceptMaps || {})[mapRef];
    return m && !m.deleted ? m : null;
  }

  function openMap(ref, conceptId) {
    mapRef = ref;
    mapSelected = conceptId || null;
    renderMapScreen();
    SC.UI.showScreen("map");
    window.scrollTo(0, 0);
    if (conceptId && window.innerWidth < 800) $("map-panel").scrollIntoView();
  }

  function renderMapScreen() {
    const map = currentMap();
    $("map-title").textContent = map ? map.title || "מפת מושגים" : "מפת מושגים";
    $("map-empty").hidden = !!map;
    $("map-body").hidden = !map;
    $("btn-map-new").hidden = !!map;
    ["btn-map-full", "btn-map-add", "btn-map-save-file", "btn-map-delete"].forEach((id) => ($(id).hidden = !map));
    if (!map) return;
    if (!map.concepts.some((c) => c.id === mapSelected)) mapSelected = null;
    drawMap();
    renderConceptPanel();
  }

  function drawMap() {
    $("map-canvas").innerHTML = SC.ConceptMap.toSvg(currentMap(), { selected: mapSelected }).svg;
  }

  async function saveMap(map) {
    currentBook.conceptMaps = { ...(currentBook.conceptMaps || {}), [map.ref]: { ...map, updatedAt: Date.now() } };
    currentBook.updatedAt = Date.now();
    await persist();
    scheduleBookListSync();
  }

  // Applies one edit to a copy of the open map and saves it.
  async function editMap(change) {
    const map = structuredClone(currentMap());
    change(map);
    await saveMap(map);
    renderMapScreen();
  }

  async function loadMapFile(file) {
    try {
      const map = SC.ConceptMap.parse(await file.text());
      const root = currentBook.scopeRef || currentBook.title;
      if (!SC.ConceptMap.isWithin(map.ref, root)) {
        throw new Error(`המפה שייכת ל-${map.ref}, ולא לספר הפתוח (${root})`);
      }
      await checkMapRefs(map);
      const existing = (currentBook.conceptMaps || {})[map.ref];
      if (existing && !existing.deleted && !confirm("כבר יש מפה לפרק הזה. להחליף אותה? התיקונים שעשיתם בה יימחקו.")) return;
      await saveMap(map);
      openMap(map.ref);
      SC.UI.toast(`נטענה מפה: ${map.concepts.length} מושגים, ${map.links.length} קשרים`);
    } catch (err) {
      SC.UI.toast(err.message || "טעינת המפה נכשלה", true);
    }
  }

  // Every paragraph a map points at must exist. A section that can't be
  // fetched (offline and not on the device) is let through unchecked.
  async function checkMapRefs(map) {
    const refs = [...new Set(map.concepts.flatMap((c) => c.refs))];
    const sections = [...new Set(refs.map((r) => SC.ConceptMap.splitRef(r).section))];
    for (const name of sections) {
      let section;
      try {
        section = await SC.Api.getSection(name);
      } catch (e) {
        if (!navigator.onLine) continue;
        throw new Error(`לא נמצא בספריא: ${name}`);
      }
      const count = Math.max(section.he.length, section.text.length);
      const bad = refs.find((r) => {
        const p = SC.ConceptMap.splitRef(r);
        return p.section === name && (section.sectionRef !== name || p.index < 0 || p.index >= count);
      });
      if (bad) throw new Error(`הפסקה ${bad} אינה קיימת בספריא`);
    }
  }

  async function renderConceptPanel() {
    const map = currentMap();
    const panel = $("map-panel");
    const c = map.concepts.find((x) => x.id === mapSelected);
    if (!c) {
      panel.innerHTML = '<p class="muted">לחצו על מושג כדי לראות את הפסקאות, הפרשנות והקשרים שלו.</p>';
      return;
    }
    const esc = SC.UI.escapeHtml;
    const attr = SC.UI.escapeAttr;
    const name = (id) => map.concepts.find((x) => x.id === id).label;
    const linkRows = map.links
      .map((l, i) => ({ l, i }))
      .filter(({ l }) => l.from === c.id || l.to === c.id)
      .map(({ l, i }) => {
        const other = l.from === c.id ? l.to : l.from;
        const btn = `<button type="button" class="link-btn" data-map-action="select" data-id="${attr(other)}">${esc(name(other))}</button>`;
        const label = esc(l.label || (l.type === "opposition" ? "מול" : "קשור"));
        const text = l.type === "opposition" ? `${label} ${btn}` : l.from === c.id ? `${label} ← ${btn}` : `${btn} ← ${label}`;
        return `<li>${text}${l.origin === "note" ? ' <span class="muted">(מהפרשנות)</span>' : ""} <button type="button" class="tag-chip-remove" data-map-action="delete-link" data-index="${i}" title="מחיקת הקשר">×</button></li>`;
      })
      .join("");
    panel.innerHTML = `
      <h3>${esc(c.label)}</h3>
      ${c.origin === "note" ? '<p class="muted">מושג מתוך הפרשנות</p>' : ""}
      <div class="row-actions">
        <button type="button" class="link-btn" data-map-action="edit">עריכת המושג</button>
        <button type="button" class="link-btn" data-map-action="delete">מחיקת המושג</button>
      </div>
      <h4>קשרים</h4>
      <ul class="map-links">${linkRows || '<li class="muted">אין קשרים</li>'}</ul>
      <button type="button" class="link-btn" data-map-action="add-link">+ קשר</button>
      <h4>פסקאות ופרשנות</h4>
      <div id="map-passages"><p class="muted">${c.refs.length ? "טוען..." : "לא שויכו פסקאות"}</p></div>`;
    if (!c.refs.length) return;

    const commentary = state.commentary[currentBook.id] || {};
    const parts = await Promise.all(
      c.refs.map(async (ref) => {
        const { section, index } = SC.ConceptMap.splitRef(ref);
        let text;
        try {
          const s = await SC.Api.getSection(section);
          text = SC.UI.stripTags((s.he.length ? s.he : s.text)[index] || "");
        } catch (e) {
          text = (commentary[ref] && commentary[ref].heText) || "הטקסט לא שמור במכשיר";
        }
        const note = commentary[ref];
        return `<div class="map-passage">
          <p>${esc(text)}</p>
          ${note && note.title ? `<strong>${esc(note.title)}</strong>` : ""}
          ${note && note.text ? `<div class="commentary-text">${SC.UI.linkify(SC.UI.mdBold(esc(note.text)))}</div>` : ""}
          <button type="button" class="link-btn" data-map-action="goto" data-ref="${attr(ref)}">מעבר לפסקה ${esc(SC.ConceptMap.shortRef(ref, map.ref))}</button>
        </div>`;
      })
    );
    // Another concept may have been picked while the text was loading.
    if (mapSelected === c.id && $("map-passages")) $("map-passages").innerHTML = parts.join("");
  }

  async function goToParagraph(ref) {
    try {
      const section = await SC.Api.getSection(SC.ConceptMap.splitRef(ref).section);
      currentBook.lastRef = currentSection.sectionRef;
      currentBook.currentRef = section.sectionRef;
      currentBook.currentHeRef = section.heRef;
      currentBook.updatedAt = Date.now();
      currentSection = section;
      extraSections = [];
      await persist();
      backToReader();
      const row = [...document.querySelectorAll("#reader-content .verse-row")].find((r) => r.dataset.ref === ref);
      if (row) row.scrollIntoView({ block: "center" });
      scheduleBookListSync();
    } catch (err) {
      SC.UI.toast(err.message || "שגיאה בטעינת הטקסט", true);
    }
  }

  function backToReader() {
    SC.UI.showScreen("reader");
    renderCurrentSection();
  }

  // All paragraphs of the map's chapter, for the concept form's checkboxes.
  const MAP_SECTION_CAP = 60;
  async function mapParagraphs(map) {
    const out = [];
    const start = await SC.Api.getSection(map.ref);
    let ref = start.firstAvailableSectionRef;
    for (let i = 0; ref && i < MAP_SECTION_CAP && SC.ConceptMap.isWithin(ref, map.ref); i++) {
      const s = await SC.Api.getSection(ref);
      (s.he.length ? s.he : s.text).forEach((line, n) => {
        out.push({ ref: SC.UI.commentaryRefFor(s.sectionRef, n), text: SC.UI.stripTags(line) });
      });
      ref = s.next;
    }
    return out;
  }

  const SIDE_LABELS = { right: "ימין", center: "אמצע", left: "שמאל" };

  async function showConceptForm(concept) {
    const map = currentMap();
    const esc = SC.UI.escapeHtml;
    const attr = SC.UI.escapeAttr;
    const c = concept || { id: null, label: "", refs: [], side: "right", row: SC.ConceptMap.nextRow(map.concepts, "right") };
    const side = (k) => map.columns[k] || SIDE_LABELS[k];
    let paragraphs;
    try {
      paragraphs = await mapParagraphs(map);
    } catch (e) {
      // Offline without the text: keep what is already assigned.
      paragraphs = c.refs.map((ref) => ({ ref, text: "" }));
    }
    $("map-panel").innerHTML = `
      <form id="form-concept" autocomplete="off">
        <h3>${concept ? "עריכת מושג" : "מושג חדש"}</h3>
        <label>שם המושג<input type="text" id="input-concept-label" maxlength="80" required value="${attr(c.label)}" /></label>
        <label>עמודה<select id="select-concept-side">${["right", "center", "left"]
          .map((k) => `<option value="${k}" ${k === c.side ? "selected" : ""}>${esc(side(k))}</option>`)
          .join("")}</select></label>
        <label>שורה (1 היא העליונה, אפשר גם חצאים)<input type="number" id="input-concept-row" min="1" max="200" step="0.5" required value="${c.row + 1}" /></label>
        <fieldset class="map-refs"><legend>פסקאות</legend>${paragraphs
          .map(
            (p) =>
              `<label class="checkbox-label"><input type="checkbox" value="${attr(p.ref)}" ${c.refs.includes(p.ref) ? "checked" : ""} /><span>${esc(SC.ConceptMap.shortRef(p.ref, map.ref))}: ${esc(p.text.slice(0, 60))}${p.text.length > 60 ? "..." : ""}</span></label>`
          )
          .join("")}</fieldset>
        <div class="row-actions">
          <button type="submit" class="primary">שמירה</button>
          <button type="button" class="secondary" data-map-action="cancel">ביטול</button>
        </div>
      </form>`;
    if (!concept) {
      $("select-concept-side").onchange = (e) => {
        $("input-concept-row").value = SC.ConceptMap.nextRow(map.concepts, e.target.value) + 1;
      };
    }
    $("form-concept").onsubmit = async (e) => {
      e.preventDefault();
      const label = $("input-concept-label").value.trim();
      if (!label) return;
      const data = {
        label,
        side: $("select-concept-side").value,
        row: Number($("input-concept-row").value) - 1,
        refs: [...document.querySelectorAll(".map-refs input:checked")].map((i) => i.value),
      };
      const id = c.id || uid();
      mapSelected = id;
      await editMap((m) => {
        const target = m.concepts.find((x) => x.id === id);
        if (target) Object.assign(target, data);
        else m.concepts.push({ id, origin: "note", ...data });
      });
      SC.UI.toast("נשמר");
    };
    $("map-panel").scrollIntoView({ block: "nearest" });
    $("input-concept-label").focus();
  }

  function showLinkForm() {
    const map = currentMap();
    const from = mapSelected;
    const others = map.concepts.filter((c) => c.id !== from);
    if (!others.length) {
      SC.UI.toast("צריך עוד מושג במפה כדי ליצור קשר");
      return;
    }
    const esc = SC.UI.escapeHtml;
    $("map-panel").innerHTML = `
      <form id="form-link" autocomplete="off">
        <h3>קשר חדש מ"${esc(map.concepts.find((c) => c.id === from).label)}"</h3>
        <label>אל<select id="select-link-to">${others.map((c) => `<option value="${SC.UI.escapeAttr(c.id)}">${esc(c.label)}</option>`).join("")}</select></label>
        <label>סוג<select id="select-link-type"><option value="relation">קשר (חץ)</option><option value="opposition">ניגוד</option></select></label>
        <label>תיאור הקשר<input type="text" id="input-link-label" maxlength="60" placeholder="לדוגמה: מביא לידי" /></label>
        <div class="row-actions">
          <button type="submit" class="primary">שמירה</button>
          <button type="button" class="secondary" data-map-action="cancel">ביטול</button>
        </div>
      </form>`;
    $("form-link").onsubmit = async (e) => {
      e.preventDefault();
      const link = {
        from,
        to: $("select-link-to").value,
        type: $("select-link-type").value,
        label: $("input-link-label").value.trim(),
        origin: "note",
      };
      await editMap((m) => m.links.push(link));
      SC.UI.toast("נשמר");
    };
  }

  function initMapScreen() {
    $("btn-open-map").onclick = () => {
      const map = SC.ConceptMap.forSection(currentBook, currentSection.sectionRef);
      openMap(map ? map.ref : null);
    };
    $("btn-back-from-map").onclick = () => {
      backToReader();
      window.scrollTo(0, 0);
    };
    $("btn-map-load").onclick = () => $("input-map-file").click();
    $("input-map-file").onchange = async (e) => {
      const file = e.target.files[0];
      e.target.value = "";
      if (file) await loadMapFile(file);
    };
    $("btn-map-new").onclick = async () => {
      // A scoped book is one chapter; in a whole book, map the open section.
      const ref = currentBook.scopeRef || currentSection.sectionRef;
      const he = currentBook.scopeRef ? currentBook.scopeHeRef : currentSection.heRef;
      await saveMap(SC.ConceptMap.normalize({ ref, title: he, concepts: [], links: [] }));
      openMap(ref);
    };
    $("btn-map-add").onclick = () => showConceptForm(null);
    $("btn-map-save-file").onclick = () => {
      const { updatedAt, ...map } = currentMap();
      const blob = new Blob([JSON.stringify(map, null, 1)], { type: "application/json" });
      downloadBlob(blob, `${map.ref.replace(/[^\w.-]+/g, "-")}.concept-map.json`);
    };
    $("btn-map-delete").onclick = async () => {
      if (!confirm("למחוק את המפה של הפרק הזה? הפרשנות לא תימחק.")) return;
      currentBook.conceptMaps = { ...currentBook.conceptMaps, [mapRef]: { ref: mapRef, deleted: true, updatedAt: Date.now() } };
      currentBook.updatedAt = Date.now();
      await persist();
      scheduleBookListSync();
      renderMapScreen();
      SC.UI.toast("המפה נמחקה");
    };

    // Printing this screen from the browser's own menu: swap in the paper
    // colors, since the screen version's solid background wastes ink.
    window.addEventListener("beforeprint", () => {
      if (!$("screen-map").classList.contains("active") || !currentMap()) return;
      $("map-canvas").innerHTML = SC.ConceptMap.toPageSvg(currentMap()).svg;
      window.addEventListener("afterprint", () => currentMap() && drawMap(), { once: true });
    });

    const select = (id) => {
      mapSelected = id;
      drawMap();
      renderConceptPanel();
      if (window.innerWidth < 800) $("map-panel").scrollIntoView();
    };
    const pick = (e) => {
      const g = e.target.closest("[data-concept]");
      if (!g) return false;
      select(g.dataset.concept);
      return true;
    };
    SC.MapViewer.init();
    $("btn-map-full").onclick = () => SC.MapViewer.open(currentMap(), { selected: mapSelected, pick: select });
    $("map-canvas").addEventListener("click", pick);
    $("map-canvas").addEventListener("keydown", (e) => {
      if ((e.key === "Enter" || e.key === " ") && pick(e)) e.preventDefault();
    });

    $("map-panel").addEventListener("click", (e) => {
      const btn = e.target.closest("[data-map-action]");
      const map = currentMap();
      if (!btn || !map) return;
      const selected = map.concepts.find((c) => c.id === mapSelected);
      switch (btn.dataset.mapAction) {
        case "select":
          mapSelected = btn.dataset.id;
          renderMapScreen();
          break;
        case "goto":
          goToParagraph(btn.dataset.ref);
          break;
        case "edit":
          showConceptForm(selected);
          break;
        case "add-link":
          showLinkForm();
          break;
        case "cancel":
          renderMapScreen();
          break;
        case "delete-link":
          if (confirm("למחוק את הקשר?")) editMap((m) => m.links.splice(Number(btn.dataset.index), 1));
          break;
        case "delete":
          if (!confirm(`למחוק את המושג "${selected.label}" ואת הקשרים שלו?`)) break;
          editMap((m) => {
            m.concepts = m.concepts.filter((c) => c.id !== selected.id);
            m.links = m.links.filter((l) => l.from !== selected.id && l.to !== selected.id);
          });
          break;
      }
    });
  }

  // ---------- Google sync / export ----------
  // One sync at a time per book: two overlapping first syncs (no sheetId yet)
  // would each create their own Sheet. Each run first pulls and merges what
  // other devices wrote (newest edit per paragraph wins), then pushes the
  // merged result - the Sheet is rewritten wholesale, so pushing without
  // pulling would erase another device's offline edits.
  // A book stays "pending" until a sync succeeds, so edits made offline are
  // pushed when the connection returns (even after the app was closed).
  const sheetSyncChains = {};
  function markSheetDirty(bookId) {
    state.pendingSheetSync = state.pendingSheetSync || {};
    state.pendingSheetSync[bookId] = true;
  }

  function syncToSheet() {
    syncBookToSheet(currentBook);
  }

  function entriesWithTombstones(bookId) {
    const tombs = (state.commentaryDeleted && state.commentaryDeleted[bookId]) || {};
    const rows = Object.keys(tombs).map((ref) => ({
      ref, title: "", text: "", heText: "", enText: "", tags: [], updatedAt: tombs[ref],
    }));
    return sortedEntries(bookId).concat(rows);
  }

  function syncBookToSheet(book) {
    if (!state || !book || !state.settings.gasUrl) return;
    const run = async () => {
      if (!state) return;
      state.pendingSheetSync = state.pendingSheetSync || {};
      state.pendingSheetSync[book.id] = false;
      try {
        if (book.sheetId && (await pullCommentary(book)) && currentBook === book) {
          renderCurrentSectionPreservingScroll();
        }
        const res = await SC.Api.callGas(state.settings.gasUrl, {
          action: "sync",
          book: bookRef(book),
          entries: entriesWithTombstones(book.id),
        });
        if (res.sheetId && !book.sheetId) {
          book.sheetId = res.sheetId;
          book.sheetUrl = res.sheetUrl;
          book.updatedAt = Date.now();
          if (currentBook === book) updateExportLink();
          scheduleBookListSync();
        }
        await persist();
      } catch (err) {
        console.warn("Sheet sync failed", err);
        if (state) {
          state.pendingSheetSync[book.id] = true;
          persist().catch(() => {});
        }
      }
    };
    sheetSyncChains[book.id] = (sheetSyncChains[book.id] || Promise.resolve()).then(run);
  }

  function flushPendingSyncs() {
    if (!state || !state.settings.gasUrl || !navigator.onLine) return;
    Object.keys(state.pendingSheetSync || {}).forEach((id) => {
      if (!state.pendingSheetSync[id]) return;
      const book = state.books.find((b) => b.id === id);
      if (book) syncBookToSheet(book);
      else delete state.pendingSheetSync[id];
    });
  }

  // ---------- Book list sync (cross-device) ----------
  // Only book metadata (titles, refs, reading position, linked sheet/doc
  // ids) syncs through this - commentary text never does, only via the
  // existing per-book sync/export.
  let bookListSyncTimer = null;
  function scheduleBookListSync() {
    clearTimeout(bookListSyncTimer);
    bookListSyncTimer = setTimeout(syncBookList, 800);
  }

  async function syncBookList() {
    if (!state.settings.gasUrl) return;
    try {
      const remote = await SC.Api.getBookList(state.settings.gasUrl);
      const customChanged = mergeRemoteBookList(remote);
      await persist();
      renderBookListOnly();
      if (customChanged && currentBook && currentBook.source === "custom" && currentSection) {
        refreshCustomSections();
        renderCurrentSectionPreservingScroll();
      }
      await SC.Api.setBookList(state.settings.gasUrl, state.books, state.deletedBookIds);
    } catch (err) {
      console.warn("Book list sync failed", err);
    }
  }

  // Last-write-wins per book, keyed by each book's own updatedAt, with
  // tombstones so a delete on one device doesn't get resurrected by a
  // stale add still sitting on another device.
  function mergeRemoteBookList(remote) {
    const remoteBooks = remote.books || [];
    const remoteDeleted = remote.deletedBookIds || {};

    Object.keys(remoteDeleted).forEach((id) => {
      const ts = remoteDeleted[id];
      if (!state.deletedBookIds[id] || ts > state.deletedBookIds[id]) {
        state.deletedBookIds[id] = ts;
      }
    });

    const merged = new Map();
    remoteBooks.forEach((rb) => merged.set(rb.id, rb));
    state.books.forEach((lb) => {
      const rb = merged.get(lb.id);
      if (!rb || (lb.updatedAt || 0) >= (rb.updatedAt || 0)) {
        merged.set(lb.id, lb);
      }
    });

    const finalBooks = [];
    merged.forEach((b, id) => {
      const deletedAt = state.deletedBookIds[id];
      if (deletedAt && deletedAt >= (b.updatedAt || 0)) return;
      finalBooks.push(b);
    });

    // Whichever side wins on updatedAt, never drop the Sheet/Doc link the
    // other side has - a stale device that merely opened the book (bumping
    // its updatedAt) must not wipe the link another device created.
    const LINK_KEYS = ["sheetId", "sheetUrl", "docId", "docUrl"];
    let customChanged = false;
    finalBooks.forEach((b) => {
      const other = remoteBooks.find((rb) => rb.id === b.id);
      const localCopy = state.books.find((lb) => lb.id === b.id);
      // Merge custom source text from whichever copy lost, both directions.
      if (other && localCopy && other !== localCopy && mergeCustomContent(b, b === localCopy ? other : localCopy)) {
        customChanged = true;
      }
      if (other && localCopy && other !== localCopy) SC.ConceptMap.mergeInto(b, b === localCopy ? other : localCopy);
      if (!other || other === b) return;
      LINK_KEYS.forEach((k) => {
        if (!b[k] && other[k]) b[k] = other[k];
      });
      // Tags only ever get added, so combine instead of letting the winning
      // side's list replace the other's (two devices adding tags offline).
      const tags = Array.from(new Set([...(b.tags || []), ...(other.tags || [])]));
      if (tags.length !== (b.tags || []).length) b.tags = tags;
    });

    state.books = finalBooks;
    if (currentBook) currentBook = finalBooks.find((b) => b.id === currentBook.id) || currentBook;
    finalBooks.forEach((b) => {
      if (!state.commentary[b.id]) state.commentary[b.id] = {};
    });
    return customChanged;
  }

  // Source-paragraph edits of a local (custom) book live in the book record
  // itself, so whichever side wins the book's updatedAt (which merely opening
  // a book bumps) used to overwrite the other device's edits. Merge them per
  // paragraph instead, newest editedAt wins. If the two copies don't have the
  // same shape (can't pair paragraphs up), keep the winner's content.
  // Returns true if b's text changed.
  function mergeCustomContent(b, other) {
    if (!b.customContent || !other.customContent) return false;
    const bc = b.customContent.chapters || [];
    const oc = other.customContent.chapters || [];
    const sameShape =
      bc.length === oc.length && bc.every((c, i) => c.paragraphs.length === oc[i].paragraphs.length);
    if (!sameShape) return false;
    let changed = false;
    bc.forEach((c, ci) => {
      c.paragraphs.forEach((p, pi) => {
        const o = oc[ci].paragraphs[pi];
        if ((o.editedAt || 0) > (p.editedAt || 0) && o.text !== p.text) {
          p.text = o.text;
          p.editedAt = o.editedAt;
          changed = true;
        }
      });
    });
    return changed;
  }

  function bookRef(book) {
    return {
      id: book.id,
      title: book.title,
      // Fold the scope into the name so two scoped entries from the same
      // parent book (e.g. two different chapters) don't collide in Drive.
      heTitle: book.scopeHeRef ? `${book.heTitle} - ${book.scopeHeRef}` : book.heTitle,
      sheetId: book.sheetId,
      docId: book.docId,
    };
  }

  function updateExportLink() {
    const docLink = $("link-open-doc");
    if (currentBook.docUrl) {
      docLink.href = currentBook.docUrl;
      docLink.hidden = false;
    } else {
      docLink.hidden = true;
    }
    const sheetLink = $("link-open-sheet");
    if (currentBook.sheetUrl) {
      sheetLink.href = currentBook.sheetUrl;
      sheetLink.hidden = false;
    } else {
      sheetLink.hidden = true;
    }
    $("export-status").textContent = currentBook.lastExportedAt
      ? "יוצא לאחרונה: " + new Date(currentBook.lastExportedAt).toLocaleString("he-IL")
      : "";
  }

  // Walks every section of the book (or, if scoped, just within that scope)
  // via next/prev chaining, producing one row per line whether or not it
  // has commentary - a text-only row still shows the source in the Doc.
  async function collectFullText(book, onProgress) {
    if (book.source === "custom") return collectCustomFullText(book);
    const commentary = state.commentary[book.id] || {};
    const start = await SC.Api.getSection(book.scopeRef || book.title);
    const entries = [];
    let sectionRef = start.firstAvailableSectionRef;
    let guard = 0;
    while (sectionRef && guard < 1000) {
      guard++;
      if (onProgress) onProgress(guard);
      const section = await SC.Api.getSection(sectionRef);
      const lines = section.he.length ? section.he : section.text;
      const enLines = section.text;
      lines.forEach((line, i) => {
        const ref = SC.UI.commentaryRefFor(section.sectionRef, i);
        const c = commentary[ref];
        entries.push({
          ref,
          chapter: section.heRef || section.sectionRef,
          heText: SC.UI.stripTags(line),
          enText: SC.UI.stripTags(enLines[i] || ""),
          title: c ? c.title || "" : "",
          text: c ? c.text || "" : "",
          tags: c ? c.tags || [] : [],
          updatedAt: c ? c.updatedAt || 0 : 0,
        });
      });
      if (!section.next || !isWithinScope(section.next, book.scopeRef)) break;
      sectionRef = section.next;
    }
    return entries;
  }

  function collectCustomFullText(book) {
    const commentary = state.commentary[book.id] || {};
    const entries = [];
    book.customContent.chapters.forEach((chapter, ci) => {
      chapter.paragraphs.forEach((p, pi) => {
        const ref = SC.UI.commentaryRefFor(`custom:${book.id}:${ci}`, pi);
        const c = commentary[ref];
        entries.push({
          ref,
          chapter: chapter.title,
          heText: `${p.letter}. ${p.text}`,
          enText: "",
          title: c ? c.title || "" : "",
          text: c ? c.text || "" : "",
          tags: c ? c.tags || [] : [],
          updatedAt: c ? c.updatedAt || 0 : 0,
        });
      });
    });
    return entries;
  }

  // Exports always cover the whole book (every paragraph, with its title and
  // comment where there is one), not just the paragraphs that have comments.
  function exportProgress(sections) {
    $("export-status").textContent = `אוסף את כל הספר... ${sections} קטעים`;
  }

  // One Sefaria link for the whole exported document (top of the file),
  // instead of a link under every paragraph. Local books have none.
  function exportBookUrl(book) {
    return book.source === "custom" ? null : SC.Api.sefariaUrl(book.scopeRef || book.title);
  }

  // Asks the script (via "ping") which version it runs. A script from before
  // versioning replies without one, which counts as outdated (version 0).
  async function checkGasVersion(url) {
    const res = await SC.Api.callGas(url, { action: "ping" });
    const version = Number(res.version) || 0;
    return { version, ok: version >= SC.GAS_VERSION_REQUIRED };
  }

  function gasOutdatedMessage(version) {
    return `הסקריפט של Google שאליו מחוברת האפליקציה ישן (גרסה ${version}, נדרשת ${SC.GAS_VERSION_REQUIRED}). ` +
      "כנראה הכתובת בהגדרות שייכת לפריסה שלא מתעדכנת אוטומטית - ראו gas/README.md.";
  }

  async function exportBook(mode) {
    if (!state.settings.gasUrl) {
      SC.UI.toast("יש להגדיר כתובת Google Apps Script בהגדרות תחילה", true);
      return;
    }
    try {
      const check = await checkGasVersion(state.settings.gasUrl);
      if (!check.ok && !confirm(gasOutdatedMessage(check.version) + "\n\nהייצוא עלול לצאת בעיצוב ישן. להמשיך בכל זאת?")) {
        return;
      }
    } catch (err) {
      // Offline or unreachable: let the export attempt report its own error.
      console.warn("Script version check failed", err);
    }
    let all;
    try {
      all = await collectFullText(currentBook, exportProgress);
    } catch (err) {
      $("export-status").textContent = "";
      SC.UI.toast(err.message || "שגיאה באיסוף הטקסט", true);
      return;
    }
    const entries =
      mode === "replace"
        ? all
        : all.filter(
            (e) => !currentBook.exportedRefs.includes(e.ref) || e.updatedAt > (currentBook.lastExportedAt || 0)
          );

    if (!entries.length) {
      $("export-status").textContent = "";
      SC.UI.toast("אין תוכן חדש לייצוא");
      return;
    }

    $("export-status").textContent = "מייצא...";
    try {
      // Maps go into a complete copy only (including a book's first export):
      // "update" appends, so it would add every map again each time.
      const maps = mode === "replace" || !currentBook.docId ? await mapsForGas(currentBook, entries) : [];
      const res = await SC.Api.callGas(state.settings.gasUrl, {
        action: "export",
        mode,
        book: bookRef(currentBook),
        bookUrl: exportBookUrl(currentBook),
        entries,
        maps,
      });
      currentBook.sheetId = res.sheetId || currentBook.sheetId;
      currentBook.sheetUrl = res.sheetUrl || currentBook.sheetUrl;
      currentBook.docId = res.docId || currentBook.docId;
      currentBook.docUrl = res.docUrl || currentBook.docUrl;
      currentBook.exportedRefs =
        mode === "replace" ? entries.map((e) => e.ref) : Array.from(new Set([...currentBook.exportedRefs, ...entries.map((e) => e.ref)]));
      currentBook.lastExportedAt = Date.now();
      currentBook.updatedAt = Date.now();
      await persist();
      updateExportLink();
      SC.UI.toast("הייצוא הושלם");
      scheduleBookListSync();
    } catch (err) {
      $("export-status").textContent = "";
      SC.UI.toast(err.message || "הייצוא נכשל", true);
    }
  }

  function exportLabel(book) {
    return book.heTitle + (book.scopeHeRef ? " - " + book.scopeHeRef : "");
  }

  // Each concept map goes right before the first exported paragraph of the
  // chapter it belongs to. Returns { [entry index]: [map, ...] }.
  function mapsByEntry(book, entries) {
    const at = {};
    SC.ConceptMap.list(book).forEach((map) => {
      if (!map.concepts.length) return;
      const i = entries.findIndex((e) => SC.ConceptMap.isWithin(e.ref, map.ref));
      if (i >= 0) (at[i] = at[i] || []).push(map);
    });
    return at;
  }

  // The concept maps as handleExport in gas/Code.gs expects them.
  async function mapsForGas(book, entries) {
    const out = [];
    for (const [i, maps] of Object.entries(mapsByEntry(book, entries))) {
      for (const map of maps) {
        const png = await SC.ConceptMap.toPng(map);
        out.push({
          beforeEntry: Number(i),
          title: map.title || "מפת מושגים",
          png: bytesToBase64(png.data),
          width: png.width,
          height: png.height,
          outline: SC.ConceptMap.outline(map),
        });
      }
    }
    return out;
  }

  function bytesToBase64(bytes) {
    let s = "";
    // In chunks: too many arguments at once overflow the call stack.
    for (let i = 0; i < bytes.length; i += 8192) s += String.fromCharCode(...bytes.subarray(i, i + 8192));
    return btoa(s);
  }

  // ---------- Print ----------
  // Fills #print-root (the only thing the print stylesheet shows) with the
  // whole book and opens the browser's print dialog, where "Save as PDF" is
  // also available.
  async function printBook() {
    const btn = $("btn-print-book");
    btn.disabled = true;
    try {
      const book = currentBook;
      const entries = await collectFullText(book, exportProgress);
      if (!entries.length) {
        SC.UI.toast("אין תוכן להדפסה");
        return;
      }
      $("print-root").innerHTML = printHtml(book, entries);
      $("export-status").textContent = "";
      // Chrome names the saved PDF after the page title.
      const title = document.title;
      document.title = exportLabel(book) + " - פרשנות";
      const done = () => {
        document.title = title;
        $("print-root").innerHTML = "";
      };
      window.addEventListener("afterprint", done, { once: true });
      window.print();
    } catch (err) {
      $("export-status").textContent = "";
      SC.UI.toast(err.message || "ההדפסה נכשלה", true);
    } finally {
      btn.disabled = false;
    }
  }

  function printHtml(book, entries) {
    const esc = SC.UI.escapeHtml;
    const rich = (s) => SC.UI.mdBold(esc(s));
    const maps = mapsByEntry(book, entries);
    let lastChapter = null;
    const body = entries.map((entry, i) => {
      let html = (maps[i] || []).map(printMapHtml).join("");
      if (entry.chapter && entry.chapter !== lastChapter) {
        lastChapter = entry.chapter;
        html += `<h2>${esc(entry.chapter)}</h2>`;
      }
      html += '<div class="print-entry">';
      if (entry.title) html += `<h3>${esc(entry.title)}</h3>`;
      if (entry.heText) html += `<p>${book.source === "custom" ? rich(entry.heText) : esc(entry.heText)}</p>`;
      if (entry.text) html += `<div class="print-comment">${rich(entry.text)}</div>`;
      if (entry.tags && entry.tags.length) html += `<div class="print-comment print-tags">תגיות: ${esc(entry.tags.join(", "))}</div>`;
      return html + "</div>";
    });
    return `<h1>${esc(exportLabel(book))}</h1>${body.join("")}`;
  }

  function printMapHtml(map) {
    const esc = SC.UI.escapeHtml;
    const items = SC.ConceptMap.outline(map).map(
      (c) => `<li><strong>${esc(c.label)}</strong>${esc(c.rest)}</li>`
    );
    return (
      `<section class="print-map"><h2>${esc(map.title || "מפת מושגים")}</h2>` +
      `${SC.ConceptMap.toPageSvg(map).svg}</section>` +
      `<section class="print-outline"><h2>המושגים והקשרים</h2><ul>${items.join("")}</ul></section>`
    );
  }

  // ---------- Word (.docx) export - no Google account needed ----------
  // Runs entirely client-side via the vendored docx.js (js/vendor/docx.min.js)
  // and triggers a normal browser download. One-shot: unlike the Google Doc
  // export there's no "update only" concept, since there's no persisted
  // remote file to diff against - it's always the current full set.
  async function exportDocx() {
    let entries;
    try {
      entries = await collectFullText(currentBook, exportProgress);
    } catch (err) {
      $("export-status").textContent = "";
      SC.UI.toast(err.message || "שגיאה באיסוף הטקסט", true);
      return;
    }
    if (!entries.length) {
      $("export-status").textContent = "";
      SC.UI.toast("אין תוכן לייצוא");
      return;
    }

    $("export-status").textContent = "בונה קובץ Word...";
    try {
      const blob = await buildDocxBlob(currentBook, entries);
      downloadBlob(blob, `${exportLabel(currentBook)} - פרשנות.docx`);
      $("export-status").textContent = "קובץ ה-Word הורד";
    } catch (err) {
      $("export-status").textContent = "";
      SC.UI.toast(err.message || "יצירת קובץ ה-Word נכשלה", true);
    }
  }

  // Mirrors gas/Code.gs's handleExport layout: title and one Sefaria link
  // on top, then per paragraph: heading, source text, comment, tags. The whole document is RTL:
  // every paragraph is bidirectional (so it is right-aligned by default and
  // punctuation/numbers order correctly), Hebrew runs are marked RTL, and the
  // default style is RTL + Hebrew so Word's spell-check and fonts match.
  async function buildDocxBlob(book, entries) {
    const { Document, Packer, Paragraph, TextRun, ImageRun, ExternalHyperlink, HeadingLevel, BorderStyle } = window.docx;
    const label = exportLabel(book);

    const para = (opts) => new Paragraph({ bidirectional: true, ...opts });
    const heRun = (text, extra) => new TextRun({ text, rightToLeft: true, ...extra });

    const children = [para({ heading: HeadingLevel.TITLE, children: [heRun(label + " - פרשנות")] })];
    const bookUrl = exportBookUrl(book);
    if (bookUrl) {
      children.push(
        para({
          children: [
            new ExternalHyperlink({
              link: bookUrl,
              children: [new TextRun({ text: "קישור לספריא", rightToLeft: true, color: "1155CC", underline: {} })],
            }),
          ],
        })
      );
    }

    // Chapter title = Heading 1, paragraph title = Heading 2; the source text
    // keeps the document font, comments get their own paragraph style (a
    // sans-serif font, bluish color, indented with a side rule) so they stand
    // apart from the source.
    const maps = mapsByEntry(book, entries);
    const addMap = async (map, onFirstPage) => {
      const png = await SC.ConceptMap.toPng(map);
      // Fits an A4 page (in pixels at 96 dpi) together with its heading.
      const scale = Math.min(560 / png.width, 760 / png.height);
      children.push(
        para({ heading: HeadingLevel.HEADING_1, pageBreakBefore: !onFirstPage, children: [heRun(map.title || "מפת מושגים")] }),
        para({
          children: [
            new ImageRun({
              type: "png",
              data: png.data,
              transformation: { width: Math.round(png.width * scale), height: Math.round(png.height * scale) },
              altText: { name: "concept-map", title: map.title || "מפת מושגים", description: "מפת מושגים" },
            }),
          ],
        }),
        para({ heading: HeadingLevel.HEADING_1, pageBreakBefore: true, children: [heRun("המושגים והקשרים")] })
      );
      SC.ConceptMap.outline(map).forEach((c) => {
        children.push(para({ children: [heRun(c.label, { bold: true }), heRun(c.rest)] }));
      });
    };

    let lastChapter = null;
    for (const [i, entry] of entries.entries()) {
      for (const map of maps[i] || []) await addMap(map, i === 0 && map === maps[i][0]);
      if (entry.chapter && entry.chapter !== lastChapter) {
        lastChapter = entry.chapter;
        children.push(para({ heading: HeadingLevel.HEADING_1, children: [heRun(entry.chapter)] }));
      }
      if (entry.title) {
        children.push(para({ heading: HeadingLevel.HEADING_2, children: [heRun(entry.title)] }));
      }
      if (entry.heText) {
        children.push(para({ children: [heRun(entry.heText)] }));
      }
      if (entry.text) {
        children.push(para({ style: "Comment", children: [heRun(entry.text)] }));
      }
      if (entry.tags && entry.tags.length) {
        children.push(para({ style: "Comment", children: [heRun("תגיות: " + entry.tags.join(", "), { italics: true })] }));
      }
      children.push(para({ children: [] }));
    }

    return Packer.toBlob(
      new Document({
        styles: {
          default: {
            document: {
              // Explicit font for every script: without it Word (notably on
              // phones) has no Hebrew glyphs for the default font and shows
              // empty boxes for headings and source text.
              run: {
                font: { ascii: "Times New Roman", hAnsi: "Times New Roman", cs: "Times New Roman", eastAsia: "Times New Roman" },
                rightToLeft: true,
                language: { value: "he-IL", bidirectional: "he-IL" },
              },
              paragraph: { bidirectional: true },
            },
          },
          paragraphStyles: [
            {
              id: "Comment",
              name: "Comment",
              basedOn: "Normal",
              quickFormat: true,
              run: { font: "Arial", color: "1F4E79", size: 22 },
              paragraph: {
                indent: { left: 360, right: 360 },
                border: { right: { style: BorderStyle.SINGLE, size: 12, space: 8, color: "9DB7D5" } },
              },
            },
          ],
        },
        sections: [{ children }],
      })
    );
  }

  function downloadBlob(blob, filename) {
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  // ---------- Settings ----------
  function initSettings() {
    $("btn-nav-settings").onclick = () => {
      $("input-gas-url").value = state.settings.gasUrl || "";
      $("settings-status").textContent = "";
      $("chk-skip-pwd").checked = SC.Auth.hasNoPassword();
      SC.UI.showScreen("settings");
    };
    $("btn-back-from-settings").onclick = goToBooks;
    $("link-to-settings").onclick = (e) => {
      e.preventDefault();
      $("btn-nav-settings").click();
    };

    $("form-settings").onsubmit = async (e) => {
      e.preventDefault();
      state.settings.gasUrl = $("input-gas-url").value.trim() || null;
      await persist();
      $("settings-status").textContent = "נשמר.";
    };

    $("btn-test-gas").onclick = async () => {
      const url = $("input-gas-url").value.trim();
      if (!url) {
        $("settings-status").textContent = "נא להזין כתובת URL תחילה";
        return;
      }
      $("settings-status").textContent = "בודק חיבור...";
      try {
        const check = await checkGasVersion(url);
        $("settings-status").textContent = check.ok
          ? `✅ החיבור תקין (גרסת סקריפט ${check.version})`
          : "⚠️ " + gasOutdatedMessage(check.version);
      } catch (err) {
        $("settings-status").textContent = "❌ " + (err.message || "החיבור נכשל");
      }
    };

    $("chk-skip-pwd").onchange = async (e) => {
      const box = e.target;
      if (box.checked) {
        if (!confirm("האפליקציה תיפתח ללא סיסמה. מתאים רק לדפדפן אישי. להמשיך?")) {
          box.checked = false;
          return;
        }
        const pending = await SC.Auth.generateNoPasswordKey();
        await SC.Storage.saveWithKey(state, pending.key);
        SC.Auth.commitNoPassword(pending);
        SC.UI.toast("הסיסמה בוטלה");
      } else {
        const pass = prompt("בחרו סיסמה חדשה:");
        if (!pass) {
          box.checked = true;
          return;
        }
        await SC.Auth.createPassphrase(pass);
        await persist();
        SC.Auth.clearNoPassword();
        SC.UI.toast("הסיסמה הופעלה");
      }
      updateLockButton();
    };

    $("btn-wipe").onclick = async () => {
      if (!confirm("פעולה זו תמחק את כל הנתונים המקומיים לצמיתות. להמשיך?")) return;
      SC.Storage.wipe();
      logout();
    };

    $("btn-copy-gas-code").onclick = copyGasCode;
  }

  const GAS_CODE_URL =
    "https://raw.githubusercontent.com/dn-scribe/sefaria-commentary/main/gas/Code.gs";

  async function copyToClipboard(text) {
    if (navigator.clipboard && window.isSecureContext) {
      await navigator.clipboard.writeText(text);
      return;
    }
    // Fallback for older browsers / non-secure contexts.
    const el = document.createElement("textarea");
    el.value = text;
    el.style.position = "fixed";
    el.style.opacity = "0";
    document.body.appendChild(el);
    el.focus();
    el.select();
    document.execCommand("copy");
    document.body.removeChild(el);
  }

  async function copyGasCode() {
    const status = $("copy-gas-status");
    status.textContent = "מוריד את הקוד...";
    try {
      const res = await fetch(GAS_CODE_URL);
      if (!res.ok) throw new Error("שגיאה בהורדת הקוד");
      const code = await res.text();
      await copyToClipboard(code);
      status.textContent = "✅ הקוד הועתק ללוח - הדביקו אותו בעורך ה-Apps Script";
    } catch (err) {
      status.textContent = "❌ ההעתקה נכשלה - השתמשו בקישור 'צפו בקובץ' והעתיקו משם ידנית";
    }
  }

  function initHeader() {
    $("btn-nav-books").onclick = goToBooks;
    $("btn-logout").onclick = logout;
    $("btn-export-update").onclick = () => exportBook("update");
    $("btn-export-replace").onclick = () => exportBook("replace");
    $("btn-export-docx").onclick = exportDocx;
    $("btn-print-book").onclick = printBook;
  }

  // Asks the server (bypassing every cache) which version is live; if it's
  // newer, drops the service worker + its caches, re-downloads the app files
  // past the browser's HTTP cache (GitHub Pages sends max-age=600) and reloads.
  async function checkForUpdate() {
    const btn = $("btn-check-update");
    btn.disabled = true;
    try {
      let res;
      try {
        res = await fetch("js/version.js?t=" + Date.now(), { cache: "no-store" });
      } catch (e) {
        SC.UI.toast("אין חיבור לאינטרנט", true);
        return;
      }
      const m = res.ok && /APP_VERSION\s*=\s*"([^"]+)"/.exec(await res.text());
      if (!m) {
        SC.UI.toast("לא ניתן לבדוק עדכון כרגע", true);
        return;
      }
      if (m[1] === SC.APP_VERSION) {
        SC.UI.toast(`הגרסה עדכנית (${SC.APP_VERSION})`);
        return;
      }
      SC.UI.toast(`מעדכן לגרסה ${m[1]}...`);
      if ("serviceWorker" in navigator) {
        const regs = await navigator.serviceWorker.getRegistrations();
        await Promise.all(regs.map((r) => r.unregister()));
      }
      if (window.caches) {
        const keys = await caches.keys();
        await Promise.all(keys.filter((k) => k.startsWith("sc-shell-")).map((k) => caches.delete(k)));
      }
      await Promise.all((SC.SHELL_FILES || []).map((u) => fetch(u, { cache: "reload" }).catch(() => null)));
      location.reload();
    } finally {
      btn.disabled = false;
    }
  }

  function initVersion() {
    $("header-version").textContent = "v" + SC.APP_VERSION;
    $("app-version").textContent = SC.APP_VERSION;
    $("btn-check-update").onclick = checkForUpdate;
    $("btn-view-changelog").onclick = () => {
      SC.UI.renderChangelog(SC.CHANGELOG);
      SC.UI.showScreen("changelog");
    };
    $("btn-back-from-changelog").onclick = () => SC.UI.showScreen("settings");
  }

  function init() {
    initAuth();
    initBookSearch();
    initReaderEvents();
    initSettings();
    initHeader();
    initMapScreen();
    initVersion();
    initOffline();
  }

  return { init };
})();

document.addEventListener("DOMContentLoaded", SC.App.init);
