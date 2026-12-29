# Concept maps

A concept map shows the ideas of one chapter and how they connect. It belongs
to a book in the app, next to your commentary, and every concept points at the
paragraphs it comes from.

## Loading a map

1. Get a map file (`.json`, in the format below) onto the device.
2. In the app, open the book or chapter the map belongs to. For a map of a
   single chapter, either the chapter added as its own book or the whole book
   will do.
3. Tap **🗺️ מפה**, then **📂 טעינת מפה מקובץ**, and pick the file.

The app checks the file before it saves anything: it must be a valid map, belong
to the open book, and point only at paragraphs that exist on Sefaria. (Offline,
paragraphs whose text isn't on the device can't be checked, and are accepted.)
If the chapter already has a map, the app asks before replacing it, because
that discards edits made in the app.

With no file at all, **מפה ריקה** starts an empty map to fill in by hand.

Books imported from Markdown have no Sefaria references, so they can't have a
map.

## Working with a map

- Tap a concept to see its paragraphs, your current commentary on them, and its
  links. "מעבר לפסקה" opens the paragraph in the reader.
- **🔍 מפה שלמה** shows the whole map on one screen. Pinch to zoom, drag to move,
  and tap a concept to go to its details.
- In the reader, each paragraph lists its concepts. Tapping one opens the map.
- Add, edit and delete concepts and links from the same screen.
- **שמירה לקובץ** downloads the map with your edits, in the same format.
  Do this before asking someone (or an AI assistant) to revise the map, and give
  them that file, so the edits aren't lost.

With Google connected, maps sync between devices as part of the book list (a
file in your own Drive). The newest version of a map wins as a whole: edits to
the same map on two devices are not combined.

## Printing

**🖨️ הדפסת הספר**, at the bottom of the reader, prints the whole book: each map
on its own page, a list of its concepts and links, then the text with titles,
commentary and tags. To get a PDF, choose "Save as PDF" in the print dialog.
Books with many chapters can take a while to collect.

A long map is folded into strips side by side, so it fits one page with readable
text. Read the right strip first. A link that runs between strips is marked with
the same number at both ends (filled where it leaves, empty where it arrives) and
written out under the map. On screen the map is never folded.

The Word export includes the maps too, as pictures. So does a full export to
Google Docs ("ייצוא גרסה מלאה חדשה", or a book's first export). "עדכון (חדשים
בלבד)" only appends new commentary, and leaves the maps in the Doc as they were.

## File format

```json
{
  "format": "sefaria-commentary/concept-map",
  "version": 1,
  "ref": "Genesis 1",
  "title": "בראשית, פרק א",
  "columns": { "right": "אור", "left": "חושך" },
  "concepts": [
    { "id": "light", "label": "אור", "refs": ["Genesis 1:3", "Genesis 1:4"], "side": "right", "row": 0 },
    { "id": "dark", "label": "חושך", "refs": ["Genesis 1:2"], "side": "left", "row": 0 },
    { "id": "split", "label": "הבדלה", "refs": ["Genesis 1:4"], "side": "center", "row": 1, "origin": "note" }
  ],
  "links": [
    { "from": "light", "to": "dark", "type": "opposition" },
    { "from": "split", "to": "light", "label": "מבדילה", "origin": "note" }
  ]
}
```

| Field | Meaning |
|---|---|
| `format`, `version` | Exactly as above. |
| `ref` | The Sefaria reference of the chapter, spelled as Sefaria spells it (`Likutei Moharan 50`). |
| `title` | Heading of the map. Optional. |
| `columns` | Headings of the right and left columns. Optional. |
| `concepts[].id` | Any text that is unique in the file; links use it. |
| `concepts[].label` | The concept's name, up to 80 characters. Two to four words fit best. |
| `concepts[].refs` | The paragraphs, down to the paragraph number (`Likutei Moharan 50:1:3`), all inside `ref`. May be empty. |
| `concepts[].side` | `right`, `center` or `left`. Default `right`. |
| `concepts[].row` | Height in the map; 0 is the top row and halves are allowed. Without it, the concept goes to the bottom of its column. |
| `links[].from`, `links[].to` | Concept ids. The arrow points at `to`. |
| `links[].type` | `relation` (an arrow, the default) or `opposition` (a line with no arrow, marked "מול"). |
| `links[].label` | What the link says, up to 60 characters. Some long links have no room for it on the map; it always shows in the concept's details. |
| `origin` (concepts and links) | `text` when it comes from the source (the default), `note` when it comes from the commentary. `note` is drawn dashed. |

## Asking an AI assistant for a map

Give it this page, the chapter's Sefaria reference, and your commentary (the
book's Google Sheet, or a Word export), and ask for a file in this format.

**Don't commit map files or commentary to this repository. It is public.**
