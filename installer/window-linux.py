# WebKitGTK window for installer/window.mjs. Exits 0 when the person closes it, anything else when it could not run.
import os
import sys

import gi

for kit, kit_version, gtk_version in (("WebKit", "6.0", "4.0"), ("WebKit2", "4.1", "3.0")):
    try:
        gi.require_version(kit, kit_version)
        gi.require_version("Gtk", gtk_version)
        break
    except ValueError:
        continue
else:
    sys.exit("Installer window: WebKitGTK is not installed")

from gi.repository import Gdk, Gio, Gtk  # noqa: E402

GTK4 = gtk_version == "4.0"
if GTK4:
    from gi.repository import WebKit
else:
    from gi.repository import WebKit2 as WebKit

URL = os.environ["MODEL_TOOLS_WINDOW_URL"]
CSS = b"window, headerbar { background: #000; color: #fff; border: 0; box-shadow: none; }"
code = 0


def fail(app, why):
    global code
    print("Installer window:", why, file=sys.stderr)
    code = 1
    app.quit()


def activate(app):
    win = Gtk.ApplicationWindow(application=app, title="model-tools installer")
    win.set_default_size(900, 680)
    bar = Gtk.HeaderBar()
    style = Gtk.CssProvider()
    # keep the drag area and window buttons without repeating the page title
    if GTK4:
        bar.set_title_widget(Gtk.Label())
        style.load_from_data(CSS.decode(), -1)
        Gtk.StyleContext.add_provider_for_display(Gdk.Display.get_default(), style, 600)
        view = WebKit.WebView(network_session=WebKit.NetworkSession.new_ephemeral())
        win.set_child(view)
    else:
        bar.set_custom_title(Gtk.Label())
        bar.set_show_close_button(True)
        style.load_from_data(CSS)
        Gtk.StyleContext.add_provider_for_screen(Gdk.Screen.get_default(), style, 600)
        view = WebKit.WebView.new_with_context(WebKit.WebContext.new_ephemeral())
        win.add(view)
    win.set_titlebar(bar)
    view.connect("load-failed", lambda _v, _e, _u, error: fail(app, error.message))
    view.connect("web-process-terminated", lambda _v, _r: fail(app, "WebKit stopped"))
    view.load_uri(URL)
    if not GTK4:
        win.show_all()
    win.present()


app = Gtk.Application(application_id="dev.modeltools.installer", flags=Gio.ApplicationFlags.NON_UNIQUE)
app.connect("activate", activate)
app.run([])
sys.exit(code)
