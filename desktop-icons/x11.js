// What is only needed on X11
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

import Gdk from 'gi://Gdk?version=4.0';
import GObject from 'gi://GObject';

// This is needed to call the methods of surfaces
try {
    await import('gi://GdkX11?version=4.0');
} catch {
    // GDK was built without support for X11
}

/** @returns {boolean} whether the windows are the ones of an X server */
export function isX11() {
    // The class of the display is not known when it was opened before the import
    return GObject.type_name(Gdk.Display.get_default().constructor.$gtype) === 'GdkX11Display';
}

/**
 * @param {Gdk.Surface} surface - a surface of any kind
 * @param {string} title - its new title
 */
export function setX11Title(surface, title) {
    surface.set_utf8_property?.('_NET_WM_NAME', title);
}
