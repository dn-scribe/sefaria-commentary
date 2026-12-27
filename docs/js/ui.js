// DOM rendering. No app/business logic here - app.js wires events into these.
window.SC = window.SC || {};

SC.UI = (function () {
  function $(id) {
    return document.getElementById(id);
  }

  function showScreen(name) {
    document.querySelectorAll(".screen").forEach((el) => el.classList.remove("active"));
    $(`screen-${name}`).classList.add("active");
    $("app-header").hidden = name === "auth";
    $("app-title-text").parentElement.classList.toggle("reader-title", name === "reader");
    if (name !== "reader") $("app-title-text").textContent = DEFAULT_TITLE;
  }

  const DEFAULT_TITLE = "📖 פרשנות";

  let toastTimer = null;
  function toast(msg, isError) {
    const el = $("toast");
    el.textContent = msg;
    el.hidden = false;
    el.classList.toggle("toast-error", !!isError);
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => (el.hidden = true), 3500);
  }

  function renderAuthMode(mode) {
    $("auth-title").textContent = mode === "create" ? "יצירת סיסמה" : "כניסה";
    $("auth-subtitle").textContent =
      mode === "create"
        ? "הסיסמה מגנה על הנתונים שלכם במכשיר הזה בלבד. אין לשכוח אותה - אין דרך לשחזר אותה."
        : "הזינו את הסיסמה שלכם כדי לפתוח את הנתונים המקומיים.";
    $("label-confirm").hidden = mode !== "create";
    $("input-passphrase-confirm").required = mode === "create";
    $("auth-error").hidden = true;
    $("input-passphrase").value = "";
    $("input-passphrase-confirm").value = "";
    $("input-passphrase").focus();
  }

  function authError(msg) {
    const el = $("auth-error");
    el.textContent = msg;
    el.hidden = false;
  }

  function renderSearchResults(items, onSelect, targetId) {
    const ul = $(targetId || "book-search-results");
    ul.innerHTML = "";
    items.forEach((item) => {
      const title = item.split("|")[0] || item;
      const li = document.createElement("li");
      li.className = "result-item";
      li.textContent = title;
      li.addEventListener("click", () => onSelect(title));
      ul.appendChild(li);
    });
  }

  function renderChangelog(entries) {
    const container = $("changelog-list");
    container.innerHTML = entries
      .map(
        (entry) => `
      <div class="changelog-entry">
        <h3>גרסה ${escapeHtml(entry.version)} <span class="muted">- ${escapeHtml(entry.date)}</span></h3>
        <ul>${entry.changes.map((c) => `<li>${escapeHtml(c)}</li>`).join("")}</ul>
      </div>`
      )
      .join("");
  }

  function renderBooks(books, handlers, tab, totalCount) {
    const list = $("book-list");
    list.innerHTML = "";
    $("empty-state").hidden = totalCount > 0;
    $("archive-empty").hidden = !(tab === "archived" && books.length === 0);
    document.querySelectorAll(".tab-btn").forEach((b) => b.classList.toggle("active", b.dataset.tab === tab));
    books.forEach((book) => {
      const li = document.createElement("li");
      li.className = "book-item";
      li.innerHTML = `
        <div class="book-info">
          <strong>${escapeHtml(book.heTitle || book.title)}${book.scopeHeRef ? " — " + escapeHtml(book.scopeHeRef) : ""}${book.source === "custom" ? ' <span class="local-badge">מקומי</span>' : ""}</strong>
          <span class="muted">${escapeHtml(book.currentHeRef || book.currentRef || "")}</span>
          <div class="offline-box" data-book-id="${escapeAttr(book.id)}">
            <span class="offline-text"></span>
            <span class="offline-actions">
              <button type="button" class="link-btn btn-dl-batch">⬇ הורדת 50 הבאים</button>
              <button type="button" class="link-btn btn-dl-full">⬇ הורדת הספר כולו</button>
              <button type="button" class="link-btn btn-dl-stop" hidden>עצירה</button>
            </span>
          </div>
        </div>
        <div class="book-actions">
          <button class="secondary btn-open">פתיחה</button>
          <button class="secondary btn-rename">שינוי שם</button>
          <button class="secondary btn-archive">${book.archived ? "שחזור מהארכיון" : "העברה לארכיון"}</button>
          <button class="danger btn-delete">מחיקה</button>
        </div>`;
      li.querySelector(".btn-rename").addEventListener("click", () => handlers.onRename(book));
      li.querySelector(".btn-archive").addEventListener("click", () => handlers.onToggleArchive(book));
      li.querySelector(".btn-open").addEventListener("click", () => handlers.onOpen(book));
      li.querySelector(".btn-delete").addEventListener("click", () => handlers.onDelete(book));
      list.appendChild(li);
    });
  }

  function commentaryRefFor(sectionRef, index) {
    return `${sectionRef}:${index + 1}`;
  }

  function renderReader(book, section, commentaryMap, extraSections) {
    extraSections = extraSections || [];
    $("app-title-text").textContent =
      (book.heTitle || book.title) + " — " + (section.heRef || section.sectionRef);

    const lines = section.he.length ? section.he : section.text;
    const enLines = section.text;
    const container = $("reader-content");
    container.innerHTML = "";

    if (!lines.length) {
      container.innerHTML = `<p class="muted">אין טקסט זמין לקטע זה.</p>`;
      return;
    }

    appendSectionRows(container, section, lines, enLines, commentaryMap, book);

    // "עוד": sections appended below the main one via the load-more button,
    // each under its own heading, for editing across a spot where the
    // app's paging splits the text awkwardly. Purely a view - real
    // navigation (next/prev/home) drops these and shows just one section.
    extraSections.forEach((sec) => {
      const secLines = sec.he.length ? sec.he : sec.text;
      if (!secLines.length) return;
      const divider = document.createElement("div");
      divider.className = "section-divider";
      divider.textContent = sec.heRef || sec.sectionRef;
      container.appendChild(divider);
      appendSectionRows(container, sec, secLines, sec.text, commentaryMap, book);
    });

    const lastSection = extraSections.length ? extraSections[extraSections.length - 1] : section;
    document.querySelectorAll(".btn-prev-section").forEach((b) => (b.disabled = !section.prev));
    document.querySelectorAll(".btn-next-section").forEach((b) => (b.disabled = !section.next));
    document.querySelectorAll(".btn-load-more").forEach((b) => (b.disabled = !lastSection.next));
  }

  // The concepts of this paragraph, from the chapter's concept map (if any).
  function conceptChips(book, ref) {
    const concepts = SC.ConceptMap.conceptsAt(book, ref);
    if (!concepts.length) return "";
    return `<div class="concept-chips">${concepts
      .map((c) => `<button type="button" class="concept-chip" data-concept="${escapeAttr(c.id)}">${escapeHtml(c.label)}</button>`)
      .join("")}</div>`;
  }

  function appendSectionRows(container, section, lines, enLines, commentaryMap, book) {
    const rawParagraphs =
      book.source === "custom" && book.customContent
        ? book.customContent.chapters[section.chapterIndex].paragraphs
        : null;
    lines.forEach((line, i) => {
      const ref = commentaryRefFor(section.sectionRef, i);
      const existing = commentaryMap[ref];
      const row = document.createElement("form");
      row.className = "verse-row";
      row.dataset.ref = ref;
      row.innerHTML = `
        <div class="verse-title-row">
          <div class="title-view" ${existing?.title ? "" : "hidden"}>
            <strong>${escapeHtml(existing?.title || "")}</strong>
            <button type="button" class="link-btn btn-edit-title">עריכה</button>
            ${existing?.text ? "" : '<button type="button" class="link-btn btn-delete-comment">מחיקה</button>'}
          </div>
          <button type="button" class="link-btn btn-add-title" ${existing?.title ? "hidden" : ""}>+ הוספת כותרת</button>
          <input type="text" class="commentary-title-input" placeholder="כותרת הקטע" value="${escapeAttr(existing?.title || "")}" hidden />
        </div>
        <div class="verse-text">
          <span class="verse-num">${i + 1}</span>
          <span class="verse-he">${rawParagraphs ? mdBold(escapeHtml(stripTags(line))) : escapeHtml(stripTags(line))}</span>
          ${book.showEnglish && enLines[i] ? `<span class="verse-en muted">${escapeHtml(stripTags(enLines[i]))}</span>` : ""}
        </div>
        ${
          rawParagraphs
            ? `<div class="source-edit-row">
          <button type="button" class="link-btn btn-edit-source">עריכת הטקסט המקורי</button>
          <textarea class="source-text-input" rows="10" hidden>${escapeHtml(rawParagraphs[i].text)}</textarea>
          <div class="row-actions source-edit-actions" hidden>
            <button type="button" class="primary btn-save-source">שמירה</button>
            <button type="button" class="secondary btn-cancel-source">ביטול</button>
          </div>
        </div>`
            : ""
        }
        ${conceptChips(book, ref)}
        <div class="verse-commentary-row">
          <div class="commentary-view" ${existing?.text ? "" : "hidden"}>
            <div class="commentary-text">${linkify(mdBold(escapeHtml(existing?.text || "")))}</div>
            ${
              existing?.tags?.length
                ? `<div class="tag-chip-list-view">${existing.tags.map((t) => `<span class="tag-chip">${escapeHtml(t)}</span>`).join("")}</div>`
                : ""
            }
            <div class="commentary-actions">
              <button type="button" class="link-btn btn-edit-comment">עריכה</button>
              <button type="button" class="link-btn btn-delete-comment">מחיקה</button>
            </div>
          </div>
          <button type="button" class="link-btn btn-add-comment" ${existing?.text ? "hidden" : ""}>+ הוספת פרשנות</button>
          <textarea class="commentary-text-input" placeholder="כתבו את הפרשנות כאן..." rows="10" hidden>${existing?.text || ""}</textarea>
          <div class="tag-editor" hidden>
            <div class="tag-chip-list">${(existing?.tags || [])
              .map(
                (t) =>
                  `<span class="tag-chip" data-tag="${escapeAttr(t)}"><span>${escapeHtml(t)}</span><button type="button" class="tag-chip-remove">×</button></span>`
              )
              .join("")}</div>
            <select class="tag-select">
              <option value="">+ הוספת תגית</option>
              ${(book.tags || []).map((t) => `<option value="${escapeAttr(t)}">${escapeHtml(t)}</option>`).join("")}
              <option value="__new__">➕ תגית חדשה...</option>
            </select>
          </div>
          <div class="row-actions commentary-save-actions" hidden>
            <button type="submit" class="primary">שמירה</button>
            <button type="button" class="secondary btn-cancel-comment">ביטול</button>
          </div>
        </div>`;
      container.appendChild(row);
    });
  }

  function escapeHtml(str) {
    return String(str || "").replace(/[&<>"']/g, (c) => ({
      "&": "&amp;",
      "<": "&lt;",
      ">": "&gt;",
      '"': "&quot;",
      "'": "&#39;",
    }[c]));
  }
  function escapeAttr(str) {
    return escapeHtml(str);
  }
  function stripTags(str) {
    return String(str || "")
      .replace(/<sup[^>]*>.*?<\/sup>/gi, "")
      .replace(/<i class="footnote">.*?<\/i>/gi, "")
      .replace(/<[^>]*>/g, "")
      .replace(/&nbsp;/gi, " ")
      .replace(/&thinsp;/gi, " ")
      .replace(/&ensp;/gi, " ")
      .replace(/&emsp;/gi, " ")
      .replace(/&amp;/gi, "&");
  }
  // Markdown bold: **text** (input must already be HTML-escaped).
  function mdBold(str) {
    return str.replace(/\*\*(?=\S)([\s\S]*?\S)\*\*/g, "<strong>$1</strong>");
  }
  function linkify(str) {
    return str.replace(/(https?:\/\/[^\s<]+)/g, (url) => `<a href="${url}" target="_blank" rel="noopener">${url}</a>`);
  }

  return {
    showScreen,
    toast,
    renderAuthMode,
    authError,
    renderSearchResults,
    renderBooks,
    renderReader,
    commentaryRefFor,
    stripTags,
    escapeHtml,
    escapeAttr,
    linkify,
    mdBold,
    renderChangelog,
  };
})();
