"""The emoji page: a scrolling grid by category with recents, and a bottom bar
(ABC, categories, backspace). Data: data/emoji.txt (from Unicode's emoji-test.txt)."""
import json
import os

from render import icon_bksp, icon_search, mix_dim, rrect

CATS = [("recent", "🕘"), ("smileys", "😀"), ("people", "👋"), ("nature", "🐻"), ("food", "🍔"),
        ("activities", "⚽"), ("travel", "🚗"), ("objects", "💡"), ("symbols", "❤️"), ("flags", "🏁")]
NAMES = {"recent": "Recent", "smileys": "Smileys", "people": "People", "nature": "Animals and nature",
         "food": "Food and drink", "activities": "Activities", "travel": "Travel and places",
         "objects": "Objects", "symbols": "Symbols", "flags": "Flags"}
COLS = 8                     # at least; wide (landscape) keyboards get more, cells stay ~46 px


def cols(width):
    return max(COLS, int(width // 46))
HEADER_H = 28
BAR_H = 44
TOP_H = 46                   # Gboard: a "Search emoji" pill above the grid (it sat in the bottom bar before 2026-11-17)
ABC_W = 56
BKSP_W = 52


class EmojiPage:
    def __init__(self, data_path, recent_path=None):
        self.data_path = data_path
        self.recent_path = recent_path
        self.groups = None
        self.recent = []
        self.scroll = 0.0
        self.rows = None
        self.width = None
        self.pressed = None          # (kind, payload)

    def load(self):
        if self.groups is not None:
            return
        self.groups = {}
        try:
            with open(self.data_path, encoding="utf-8") as f:
                for line in f:
                    parts = line.rstrip("\n").split("\t")
                    if len(parts) >= 2:
                        self.groups.setdefault(parts[0], []).append(parts[1])
        except OSError:
            pass
        try:
            with open(self.recent_path, encoding="utf-8") as f:
                self.recent = json.load(f)[:32]
        except (OSError, ValueError, TypeError):
            self.recent = []

    def use(self, em):
        self.recent = [em] + [e for e in self.recent if e != em][:31]
        if self.recent_path:
            try:
                os.makedirs(os.path.dirname(self.recent_path), exist_ok=True)
                with open(self.recent_path + ".tmp", "w", encoding="utf-8") as f:
                    json.dump(self.recent, f)
                os.replace(self.recent_path + ".tmp", self.recent_path)
            except OSError:
                pass
        self.rows = None

    # ---------- layout ----------
    def layout(self, width):
        self.load()
        if self.rows is not None and self.width == width:
            return self.rows
        self.width = width
        n = cols(width)
        cell = width / n
        rows, y = [], 0.0
        self.cat_y = {}
        for cat, _icon in CATS:
            items = self.recent if cat == "recent" else self.groups.get(cat, [])
            if not items:
                continue
            self.cat_y[cat] = y
            rows.append((y, HEADER_H, "header", NAMES[cat]))
            y += HEADER_H
            for i in range(0, len(items), n):
                rows.append((y, cell, "emoji", items[i:i + n]))
                y += cell
        self.total_h = y
        self.rows = rows
        return rows

    def grid_h(self, view):
        """Height of the scrolling grid, which runs from TOP_H to the bar."""
        return view.geo.height - BAR_H - TOP_H

    def search_box(self, view):
        return (8, 7, view.geo.width - 16, TOP_H - 12)

    def clamp(self, view):
        self.layout(view.geo.width)
        self.scroll = max(0.0, min(self.scroll, max(0.0, self.total_h - self.grid_h(view))))

    def bar_cells(self, view):
        W = view.geo.width
        cw = (W - ABC_W - BKSP_W) / len(CATS)
        cells = [(0, ABC_W, "abc", None)]
        cells += [(ABC_W + i * cw, cw, "cat", c) for i, (c, _icon) in enumerate(CATS)]
        cells.append((W - BKSP_W, BKSP_W, "bksp", None))
        return cells

    def hit(self, view, x, y):
        """(kind, payload): ('emoji', '😀') ('cat', 'food') ('abc', None) ('bksp', None)."""
        gh = self.grid_h(view)
        if y < TOP_H:
            return "search", None
        if y >= TOP_H + gh:
            for cx, cw, kind, payload in self.bar_cells(view):
                if cx <= x < cx + cw:
                    return kind, payload
            return None, None
        yy = y - TOP_H + self.scroll
        cell = view.geo.width / cols(view.geo.width)
        for ry, rh, kind, payload in self.layout(view.geo.width):
            if ry <= yy < ry + rh and kind == "emoji":
                i = int(x // cell)
                return ("emoji", payload[i]) if i < len(payload) else (None, None)
        return None, None

    def current_cat(self, view):
        cur = None
        for cat, y in self.cat_y.items():
            if y <= self.scroll + 1:
                cur = cat
        return cur

    def jump(self, view, cat):
        self.layout(view.geo.width)
        if cat in self.cat_y:
            self.scroll = self.cat_y[cat]
            self.clamp(view)

    # ---------- drawing ----------
    def draw(self, cr, view, P):
        t = view.theme
        W, H = view.geo.width, view.geo.height
        rows = self.layout(W)
        self.clamp(view)
        cr.set_source_rgba(*t.bg)
        cr.paint()
        gh = self.grid_h(view)
        cell = W / cols(W)
        size = cell * 0.56
        # the search pill (Gboard's emoji page opens with it on top)
        sx, sy, sw, sh = self.search_box(view)
        cr.set_source_rgba(*(t.pressed if self.pressed == ("search", None) else t.key))
        rrect(cr, sx, sy, sw, sh, sh / 2)
        cr.fill()
        icon_search(cr, sx + 20, sy + sh / 2, 16, t.dim)
        P.text(cr, "Search emoji", sx + 36, sy + sh / 2, 14, mix_dim(t), align="left")
        cr.save()
        cr.rectangle(0, TOP_H, W, gh)
        cr.clip()
        cr.translate(0, TOP_H)
        for ry, rh, kind, payload in rows:
            y = ry - self.scroll
            if y + rh < 0 or y > gh:
                continue
            if kind == "header":
                P.text(cr, payload, 14, y + rh / 2 + 2, 13, t.dim, "medium", align="left")
            else:
                for i, em in enumerate(payload):
                    cx = i * cell + cell / 2
                    if self.pressed == ("emoji", em):
                        cr.set_source_rgba(*t.pressed[:3], 0.7)
                        rrect(cr, i * cell + 3, y + 3, cell - 6, rh - 6, t.radius)
                        cr.fill()
                    P.text(cr, em, cx, y + rh / 2, size, t.text, emoji=True)
        cr.restore()
        # bar
        gh += TOP_H
        cr.set_source_rgba(*t.bg)
        cr.rectangle(0, gh, W, BAR_H)
        cr.fill()
        cur = self.current_cat(view)
        for cx, cw, kind, payload in self.bar_cells(view):
            mid = cx + cw / 2
            cy = gh + BAR_H / 2
            if kind == "abc":
                cr.set_source_rgba(*t.mod)
                rrect(cr, cx + 6, gh + 6, cw - 12, BAR_H - 12, t.radius)
                cr.fill()
                P.text(cr, "ABC", mid, cy, 14, t.text, "medium")
            elif kind == "bksp":
                icon_bksp(cr, mid, cy, 20, t.text)
            else:
                icon = dict(CATS)[payload]
                if payload == cur:
                    # a pill as wide as the cell (a 16 px circle overlapped its neighbours)
                    cr.set_source_rgba(*t.key)
                    rrect(cr, cx + 1.5, cy - 15, cw - 3, 30, 12)
                    cr.fill()
                cr.push_group()
                P.text(cr, icon, mid, cy, 17, t.text, emoji=True)
                cr.pop_group_to_source()
                cr.paint_with_alpha(1.0 if payload == cur else 0.6)
