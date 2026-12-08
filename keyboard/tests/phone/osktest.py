#!/usr/bin/python3
"""A GTK4 text view for keyboard tests on the phone: its text is mirrored to
$XDG_RUNTIME_DIR/osktest.txt on every change, so a test can read what really landed in the app.
Run: ~/phone/bin/hypr exec --id osktest python3 osktest.py"""
import os

import gi

gi.require_version("Gtk", "4.0")
from gi.repository import Gtk  # noqa: E402

OUT = os.path.join(os.environ.get("XDG_RUNTIME_DIR", "/tmp"), "osktest.txt")


def on_activate(app):
    win = Gtk.ApplicationWindow(application=app, title="osktest")
    tv = Gtk.TextView(wrap_mode=Gtk.WrapMode.WORD_CHAR, vexpand=True)
    tv.set_margin_start(12)
    tv.set_margin_top(12)
    buf = tv.get_buffer()

    def changed(b):
        with open(OUT + ".tmp", "w") as f:
            f.write(b.get_text(b.get_start_iter(), b.get_end_iter(), True))
        os.replace(OUT + ".tmp", OUT)
    buf.connect("changed", changed)
    changed(buf)
    win.set_child(tv)
    win.present()
    tv.grab_focus()


app = Gtk.Application(application_id="sh.phone.osktest")
app.connect("activate", on_activate)
app.run([])
