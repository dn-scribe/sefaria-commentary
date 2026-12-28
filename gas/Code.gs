/**
 * Sefaria Commentary - Google Apps Script backend.
 *
 * Deploy:
 *   1. https://script.google.com/ -> New project, paste this file in as Code.gs.
 *   2. Deploy -> New deployment -> type "Web app".
 *   3. Execute as: Me. Who has access: Anyone (NOT "Only myself" - that
 *      rejects every request with 401, since a browser fetch() has no way
 *      to prove it's you; the code still only ever runs as you either way,
 *      and the deployment URL is an unguessable secret token).
 *   4. Deploy, authorize the requested Drive/Docs/Sheets scopes.
 *   5. Copy the web app URL into the app's Settings screen.
 *
 * Each book gets its own Google Sheet (acts as the synced "database" of
 * commentary) and its own Google Doc (the exported, readable document).
 * The app sends the sheet/doc ids back on every call once they exist, so
 * this script never has to keep its own index of books.
 */

/**
 * Version of this script's behavior. Bump it whenever Code.gs changes in a
 * way the app depends on, together with SC.GAS_VERSION_REQUIRED in
 * docs/js/version.js - the app compares the two (via "ping") to detect that
 * its Settings URL points at an outdated deployment.
 */
var GAS_VERSION = 3;

function doGet() {
  return ContentService.createTextOutput("Sefaria Commentary GAS endpoint is running.");
}

function doPost(e) {
  var result;
  try {
    var payload = JSON.parse(e.postData.contents);
    switch (payload.action) {
      case "ping":
        result = { ok: true, version: GAS_VERSION };
        break;
      case "sync":
        result = handleSync(payload);
        break;
      case "getCommentary":
        result = handleGetCommentary(payload);
        break;
      case "export":
        result = handleExport(payload);
        break;
      case "deleteBook":
        result = handleDelete(payload);
        break;
      case "getBookList":
        result = handleGetBookList();
        break;
      case "setBookList":
        result = handleSetBookList(payload);
        break;
      default:
        throw new Error("Unknown action: " + payload.action);
    }
  } catch (err) {
    result = { error: err.message };
  }
  return ContentService.createTextOutput(JSON.stringify(result)).setMimeType(
    ContentService.MimeType.JSON
  );
}

var COMMENTARY_COLUMNS = ["Ref", "Title", "Comment", "Source (He)", "Source (En)", "Updated At", "Tags"];

function getOrCreateSheet(book) {
  var ss;
  if (book.sheetId) {
    ss = SpreadsheetApp.openById(book.sheetId);
  } else {
    ss = SpreadsheetApp.create("Sefaria Commentary - " + (book.heTitle || book.title));
    ss.getSheets()[0].setName("Commentary");
  }
  return ss;
}

function getOrCreateDoc(book) {
  if (book.docId) {
    return DocumentApp.openById(book.docId);
  }
  return DocumentApp.create((book.heTitle || book.title) + " - פרשנות");
}

/** Appends an RTL paragraph (right-to-left direction + right-aligned). */
function appendRightParagraph(body, text) {
  var p = body.appendParagraph(text);
  p.setLeftToRight(false);
  p.setAlignment(DocumentApp.HorizontalAlignment.RIGHT);
  return p;
}

/** Appends a normal-text RTL paragraph, with every attribute set explicitly
 * (Docs can carry the previous heading's style onto an appended paragraph).
 * Source text keeps a serif font; comments (isComment) get their own look:
 * a sans-serif font, blue, indented on both sides. */
function appendBodyParagraph(body, text, isComment) {
  var p = appendRightParagraph(body, text);
  p.setHeading(DocumentApp.ParagraphHeading.NORMAL);
  p.setBold(false).setItalic(false).setUnderline(false);
  if (isComment) {
    p.setFontFamily("Arial").setForegroundColor("#1f4e79").setFontSize(11);
    p.setIndentStart(18).setIndentEnd(18);
  } else {
    p.setFontFamily("Times New Roman").setForegroundColor("#000000").setFontSize(12);
    p.setIndentStart(0).setIndentEnd(0);
  }
  return p;
}

/** Appends an RTL paragraph whose text is a clickable link to url. */
function appendLinkParagraph(body, label, url) {
  var p = appendRightParagraph(body, label);
  p.editAsText().setLinkUrl(0, label.length - 1, url).setUnderline(true).setForegroundColor("#1155cc");
  return p;
}

/** Appends a concept map: heading and drawing on one page, then its concepts
 * and links as text (nothing in a Doc's picture can be tapped or searched). */
function appendConceptMap(body, map, onNewPage) {
  if (onNewPage) body.appendPageBreak();
  appendRightParagraph(body, map.title).setHeading(DocumentApp.ParagraphHeading.HEADING1);

  var blob = Utilities.newBlob(Utilities.base64Decode(map.png), "image/png", "concept-map.png");
  var image = body.appendImage(blob);
  // Page sizes are in points and image sizes in pixels (1pt = 4/3px). The
  // height leaves room for the document title, link and heading above it.
  // A pageless Doc may report no page size, hence the A4 fallbacks.
  var room = {
    width: (body.getPageWidth() || 595) - (body.getMarginLeft() || 0) - (body.getMarginRight() || 0),
    height: (body.getPageHeight() || 842) - (body.getMarginTop() || 0) - (body.getMarginBottom() || 0) - 130,
  };
  var scale = Math.min((room.width * 4) / 3 / map.width, (room.height * 4) / 3 / map.height);
  image.setWidth(Math.round(map.width * scale)).setHeight(Math.round(map.height * scale));
  image.setAltTitle(map.title);
  var holder = image.getParent();
  if (holder.getType() === DocumentApp.ElementType.PARAGRAPH) {
    holder.asParagraph().setHeading(DocumentApp.ParagraphHeading.NORMAL);
    holder.asParagraph().setAlignment(DocumentApp.HorizontalAlignment.CENTER);
  }

  body.appendPageBreak();
  appendRightParagraph(body, "המושגים והקשרים").setHeading(DocumentApp.ParagraphHeading.HEADING1);
  (map.outline || []).forEach(function (item) {
    var p = appendBodyParagraph(body, item.label + item.rest, false);
    p.editAsText().setBold(0, item.label.length - 1, true);
  });
  appendBodyParagraph(body, "", false);
}

/** Sheet always mirrors the full current commentary set for the book - this
 * is what a different device reads back via handleGetCommentary, so it
 * carries the source-text snapshot too, not just the comment. */
function handleSync(payload) {
  var book = payload.book;
  var entries = payload.entries || [];
  var ss = getOrCreateSheet(book);
  var sheet = ss.getSheetByName("Commentary") || ss.getSheets()[0];
  var cols = COMMENTARY_COLUMNS.length;

  sheet.getRange(1, 1, 1, cols).setValues([COMMENTARY_COLUMNS]).setFontWeight("bold");

  var lastRow = sheet.getLastRow();
  if (lastRow > 1) {
    sheet.getRange(2, 1, lastRow - 1, sheet.getLastColumn()).clearContent();
  }
  entries.forEach(function (entry, i) {
    sheet
      .getRange(i + 2, 1, 1, cols)
      .setValues([
        [
          entry.ref,
          entry.title || "",
          entry.text || "",
          entry.heText || "",
          entry.enText || "",
          new Date(entry.updatedAt).toISOString(),
          (entry.tags || []).join(", "),
        ],
      ]);
  });

  return { sheetId: ss.getId(), sheetUrl: ss.getUrl() };
}

/** Reads the Sheet back, so a different device can recover commentary that
 * was written from elsewhere - the Sheet is the durable cross-device copy. */
function handleGetCommentary(payload) {
  var book = payload.book || {};
  if (!book.sheetId) return { entries: [] };
  var ss = SpreadsheetApp.openById(book.sheetId);
  var sheet = ss.getSheetByName("Commentary") || ss.getSheets()[0];
  var lastRow = sheet.getLastRow();
  if (lastRow < 2) return { entries: [] };

  var values = sheet.getRange(2, 1, lastRow - 1, COMMENTARY_COLUMNS.length).getValues();
  var entries = values
    .filter(function (row) {
      return row[0];
    })
    .map(function (row) {
      return {
        ref: row[0],
        title: row[1],
        text: row[2],
        heText: row[3],
        enText: row[4],
        updatedAt: row[5] ? new Date(row[5]).getTime() : 0,
        tags: row[6]
          ? String(row[6])
              .split(",")
              .map(function (t) {
                return t.trim();
              })
              .filter(function (t) {
                return t;
              })
          : [],
      };
    });
  return { entries: entries };
}

/**
 * Writes original text + comments into the Doc.
 * mode "update": appends only the entries the client says are new/changed.
 * mode "replace": clears the Doc and writes a fresh full copy (the Doc's
 * own version history in Drive keeps the previous content).
 * payload.maps (optional) are concept maps, each written before the entry at
 * its beforeEntry index: { beforeEntry, title, png (base64), width, height,
 * outline: [{ label, rest }] }.
 */
function handleExport(payload) {
  var book = payload.book;
  var mode = payload.mode;
  var entries = payload.entries || [];
  var maps = payload.maps || [];
  var bookUrl = payload.bookUrl || "";
  var ss = getOrCreateSheet(book);
  var doc = getOrCreateDoc(book);
  var body = doc.getBody();

  if (mode === "replace") body.clear();
  var wroteTitle = false;
  if (body.getText().trim() === "") {
    appendRightParagraph(body, (book.heTitle || book.title) + " - פרשנות").setHeading(
      DocumentApp.ParagraphHeading.TITLE
    );
    if (bookUrl) appendLinkParagraph(body, "קישור לספריא", bookUrl);
    wroteTitle = true;
  }

  var lastChapter = null;
  entries.forEach(function (entry, i) {
    maps.forEach(function (map) {
      if (map.beforeEntry === i) appendConceptMap(body, map, i > 0);
    });
    // Chapter title (Heading 1, whenever the chapter changes), then the
    // paragraph's optional title (Heading 2), the source text, and the
    // comment at the bottom in its own font/color/indent. No per-paragraph
    // Sefaria link: the document carries one link at the top.
    if (entry.chapter && entry.chapter !== lastChapter) {
      lastChapter = entry.chapter;
      appendRightParagraph(body, entry.chapter).setHeading(DocumentApp.ParagraphHeading.HEADING1);
    }
    if (entry.title) {
      appendRightParagraph(body, entry.title).setHeading(DocumentApp.ParagraphHeading.HEADING2);
    }
    if (entry.heText) {
      appendBodyParagraph(body, entry.heText, false);
    }
    if (entry.text) {
      appendBodyParagraph(body, entry.text, true);
    }
    if (entry.tags && entry.tags.length) {
      appendBodyParagraph(body, "תגיות: " + entry.tags.join(", "), true).setItalic(true);
    }
    appendBodyParagraph(body, "", false);
  });
  // body.clear() (and a brand-new Doc) leaves one empty paragraph at the top.
  if (wroteTitle && body.getNumChildren() > 1) {
    var first = body.getChild(0);
    if (first.getType() === DocumentApp.ElementType.PARAGRAPH && first.asParagraph().getText() === "") {
      body.removeChild(first);
    }
  }
  doc.saveAndClose();

  return {
    sheetId: ss.getId(),
    sheetUrl: ss.getUrl(),
    docId: doc.getId(),
    docUrl: doc.getUrl(),
  };
}

var BOOK_LIST_FILE_NAME = "Sefaria Commentary - Book List";

// A single JSON file in Drive holding the book list (titles, refs, reading
// position, linked sheet/doc ids) so it can sync across devices. Commentary
// text itself is never sent here - only through explicit sync/export.
function getBookListFile() {
  var files = DriveApp.getFilesByName(BOOK_LIST_FILE_NAME);
  if (files.hasNext()) return files.next();
  return DriveApp.createFile(
    BOOK_LIST_FILE_NAME,
    JSON.stringify({ books: [], deletedBookIds: {} }),
    MimeType.PLAIN_TEXT
  );
}

function handleGetBookList() {
  var file = getBookListFile();
  try {
    var data = JSON.parse(file.getBlob().getDataAsString());
    return { books: data.books || [], deletedBookIds: data.deletedBookIds || {} };
  } catch (e) {
    return { books: [], deletedBookIds: {} };
  }
}

function handleSetBookList(payload) {
  var file = getBookListFile();
  file.setContent(
    JSON.stringify({
      books: payload.books || [],
      deletedBookIds: payload.deletedBookIds || {},
    })
  );
  return { ok: true };
}

function handleDelete(payload) {
  var book = payload.book || {};
  if (book.sheetId) {
    try {
      DriveApp.getFileById(book.sheetId).setTrashed(true);
    } catch (e) {}
  }
  if (book.docId) {
    try {
      DriveApp.getFileById(book.docId).setTrashed(true);
    } catch (e) {}
  }
  return { ok: true };
}
