# Home widgets: the standard

Widgets on this phone work like widgets on iOS and Android. They sit in the Apps grid on any page, as blocks of icon
cells, and the owner adds, moves, resizes and removes them. Every widget follows the standard below, whether it is
built in or made by an agent. The OS enforces it: `bin/app-new --widget` scaffolds it, `bin/app-check` and design-lint
refuse a widget that breaks it, and the home screen does not offer or draw a manifest entry that breaks it.

The code behind it: `shell/ui/widgetsize.js` (the sizes and checks, shared by the shell, the server and app-check),
`shell/ui/homeedit.js` (widgets in the layout model), `shell/ui/app.js` (`widgetSlot`, `widgetGallery`,
`dndBeginWidget`, `postAppWidget`) and `shell/appmake.mjs` (`scaffold`, `checkApp`).

## Sizes

| Size | Cells (columns x rows) | About, at the default scale |
|---|---|---|
| `small` | 2 x 2 | 150 x 190 CSS px |
| `medium` | 4 x 2 | 330 x 190 CSS px |
| `large` | 4 x 4 | 330 x 400 CSS px |

A widget covers its cells and the gaps between them. Icons flow around it and never sit under it. On the 5-column grid
the cell counts stay the same, so a medium widget leaves one column for icons. The pixel sizes change with the display
size, the text size and app names on or off. A page must fit any box of its size, not one exact one: use flex and %,
and no fixed widths wider than about 150 px.

Old names still load: `wide` (the full-width card of the old band above Apps 1) is `medium`, and a manifest's single
`"size"` reads as `"sizes": [that size]`. app-check warns about both.

## The manifest entry

```json
"api": ["notes"],
"widgets": [{
  "id": "note", "name": "Note",
  "sizes": ["small", "medium", "large"],
  "page": "widget.html",
  "app": "notes",
  "tap": {"view": "app", "app": "notes"},
  "sources": ["notes.glance"]
}]
```

| Field | Rule |
|---|---|
| `id` | letters, digits, `-` or `_`, unique in the app |
| `name` | what the Widgets sheet shows |
| `sizes` | one or more of `small`, `medium`, `large`. Declare two or more when the content allows: the owner picks among them |
| `page` | an `.html` file in the app folder |
| `app` | this app's id |
| `tap` | `{"view": "app", "app": "<this app>"}` and an optional `"link"` (no spaces or `#`): a tap on the card opens it |
| `sources`, `actions` | optional live data and buttons (docs/APPS.md "Home widgets"); a source needs its family in `"api"` |
| `aliases` | optional: old ids of the same widget, so a widget placed under such an id still finds this entry |

One entry is one widget. Different sizes of the same content are one entry with several `sizes`, not one entry per
size. (Before this standard, calendar, notes and player had one entry per size. Their old ids are now `aliases`.)

## The page

The page runs in a sandboxed frame with an opaque origin. It has no cookie, no API, no `fetch`, no storage, and it
takes no touches. It gets everything in one message, sent at load, when its data changes and when its size changes:

```js
addEventListener("message", (e) => {
  const m = e.data;
  if (!m || m.type !== "widget-data") return;
  // m.ink: {text, dim, accent, font}, the card's colours on this wallpaper
  // m.data: one key per source (the part after the dot) and the manifest's "data" keys
  // m.size: "small" | "medium" | "large"; m.cols, m.rows: its cells; m.w, m.h: the card in CSS px
  document.body.dataset.size = m.size;
  paint(m.data);
});
parent.postMessage({ type: "widget-ready" }, "*");
```

Rules app-check enforces (errors unless marked):

- It posts `{type: "widget-ready"}`, or the card stays blank.
- No `fetch`, `localStorage`, `sessionStorage` or `indexedDB`: the data comes in the message.
- `html, body { overflow: hidden }` and no `overflow: auto` or `scroll` anywhere. A widget never scrolls and nothing
  spills out of the card: show less on a smaller size.
- It declares `sizes` from the standard, and a `tap` that opens its own app.
- Warning: it declares more than one size but never reads `m.size`, so every size looks the same.
- Warning: a fixed width wider than its smallest card.

Also follow docs/DESIGN-SYSTEM.md section 7: one glanceable fact and at most two secondary lines on small; use the
`ink` colours on a transparent background; no animations except a value changing; a dim placeholder when there is no
data, never stale numbers.

A good layout per size: small shows the one fact (the next event, the note's title); medium adds a line or a short
list beside or under it; large shows a longer list or more of the text. Examples: `apps/calendar/widget.html` (1, 3 or
7 events), `apps/notes/widget.html`, `apps/player/widget.html` (small and medium, with a play/pause button through
`widget-hot`).

## Building one (agents)

1. `bin/app-new <id> --widget` gives an app with a widget that already meets the standard: `sizes: ["small", "medium"]`
   and a `widget.html` that lays out by `body[data-size]`. `--widget small,medium,large` (any comma list) picks the sizes.
2. Fill `widget.html` from the message. Keep every declared size readable.
3. `bin/app-check apps/<id> --render` must print ok. Then look at the widget once on the phone (the owner adds it from
   edit mode > Widgets), at each size it declares.

Do not draw a widget any other way (an overlay, a page script on the home screen, a mod slot): the home screen's
widgets are app widgets on the grid.

## How the owner uses them

- Add: long press an empty spot of an Apps page (edit mode), Widgets, then a size button under a widget. It goes at
  the top of the page on screen and the icons move down. Each widget can be on the home screen once.
- Move: in edit mode hold a widget (200 ms) and drag it, across pages too (hold at the screen edge). It snaps to the
  nearest place that fits; icons in the way move on, to the next page when the page is full.
- Resize: in edit mode tap the corner handle and pick a size, or out of edit mode long press the widget and pick a
  size in its menu. Only the sizes the widget declares are offered. It keeps its corner when the new size fits there,
  else it moves to the nearest place on its page that fits; no room means it stays as it was.
- Remove: the minus badge in edit mode, or Remove widget in its menu (both ask first).

The layout keeps the widgets with the icons (`POST /api/apps/layout` `widgets`, settings `appsWidgets`), with undo.
A phone that had the old widget band above Apps 1 gets those cards as widgets on the top two rows of Apps 1 once, with
the icons moved down two rows (`homeedit.js` `load`, `band`).
