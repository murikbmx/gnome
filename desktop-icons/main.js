// The entry point: reads the monitor geometry from the shell
//
// Part of the GNOME Shell desktop icons, based on the Desktop Icons NG
// extension (https://gitlab.com/rastersoft/desktop-icons-ng)
// Copyright (C) 2019-2025 Sergio Costas (rastersoft@gmail.com)
// Based on code original (C) Carlos Soriano
//
// This program is free software: you can redistribute it and/or modify
// it under the terms of the GNU General Public License as published by
// the Free Software Foundation, version 3 of the License.
//
// This program is distributed in the hope that it will be useful,
// but WITHOUT ANY WARRANTY; without even the implied warranty of
// MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
// GNU General Public License for more details.
//
// You should have received a copy of the GNU General Public License
// along with this program.  If not, see <http://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: GPL-3.0-only

import Adw from 'gi://Adw?version=1';
import Gdk from 'gi://Gdk?version=4.0';
import GioUnix from 'gi://GioUnix';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Gtk from 'gi://Gtk?version=4.0';

import Gettext from 'gettext';
import {exit} from 'system';

import * as Config from './misc/config.js';

Gio._promisify(Gio.DBusConnection.prototype, 'call');
Gio._promisify(Gio.DBusProxy, 'new_for_bus');
Gio._promisify(Gio.DataInputStream.prototype, 'read_line_async', 'read_line_finish_utf8');
Gio._promisify(Gio.File.prototype, 'enumerate_children_async');
Gio._promisify(Gio.File.prototype, 'load_bytes_async');
Gio._promisify(Gio.File.prototype, 'make_directory_async');
Gio._promisify(Gio.File.prototype, 'copy_async');
Gio._promisify(Gio.File.prototype, 'query_info_async');
Gio._promisify(Gio.File.prototype, 'replace_contents_bytes_async', 'replace_contents_finish');
Gio._promisify(Gio.File.prototype, 'set_attributes_async');
Gio._promisify(Gio.FileEnumerator.prototype, 'next_files_async');
Gio._promisify(Gio.OutputStream.prototype, 'splice_async');
Gio._promisify(Gdk.Clipboard.prototype, 'read_async');
Gio._promisify(Gdk.Clipboard.prototype, 'read_value_async');
Gio._promisify(Gdk.Drop.prototype, 'read_value_async');

Gettext.bindtextdomain(Config.GETTEXT_PACKAGE, Config.LOCALEDIR);
Gettext.textdomain(Config.GETTEXT_PACKAGE);

// This is what the window's application ID gets derived from
GLib.set_prgname('org.gnome.Shell.DesktopIcons');

// On Wayland, the shell only recognizes the windows of its own connection
Gdk.set_allowed_backends(GLib.getenv('WAYLAND_SOCKET') ? 'wayland' : 'x11');
Adw.init();

const loop = new GLib.MainLoop(null, false);

const cssProvider = new Gtk.CssProvider();
cssProvider.load_from_resource('/org/gnome/Shell/DesktopIcons/stylesheet.css');
Gtk.StyleContext.add_provider_for_display(Gdk.Display.get_default(),
    cssProvider, Gtk.STYLE_PROVIDER_PRIORITY_APPLICATION);

const {DesktopManager} = await import('./desktopManager.js');
const manager = new DesktopManager();

async function readGeometry() {
    const stdin = new Gio.DataInputStream({
        base_stream: new GioUnix.InputStream({fd: 0, close_fd: false}),
    });

    while (true) {
        // eslint-disable-next-line no-await-in-loop
        const [line] = await stdin.read_line_async(GLib.PRIORITY_DEFAULT, null);
        if (line === null)
            return;
        manager.setMonitors(JSON.parse(line));
    }
}

let status = 0;
readGeometry().catch(e => {
    logError(e, 'Failed to read the monitor geometry');
    status = 1;
}).finally(() => loop.quit());

await loop.runAsync();
exit(status);
