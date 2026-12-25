// Turns the templates and scripts folders into menus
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

import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

import {compareNames} from './util.js';

// The folder could be a wrong one, or have links that make a loop
const MAX_ENTRIES = 100;

const ATTRIBUTES = 'standard::name,standard::type,standard::is-hidden,access::can-execute';

export class FolderMenu {
    /**
     * @param {Gio.File?} folder
     * @param {Function} filter - gets the info of a file, tells whether to list it
     */
    constructor(folder, filter = () => true) {
        this._folder = folder;
        this._filter = filter;
        this._monitors = [];
        this._refreshId = 0;
        this._serial = 0;

        /** Pairs of a name, and either a file or an array of further entries */
        this.entries = [];

        if (folder && !folder.equal(Gio.File.new_for_path(GLib.get_home_dir())))
            this._refresh().catch(logError);
    }

    _queueRefresh() {
        if (this._refreshId)
            return;

        this._refreshId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 500, () => {
            this._refreshId = 0;
            this._refresh().catch(logError);
            return GLib.SOURCE_REMOVE;
        });
    }

    async _refresh() {
        const serial = ++this._serial;
        this._monitors.forEach(m => m.cancel());
        this._monitors = [];

        const entries = await this._readFolder(this._folder, {count: 0}, serial);
        if (serial === this._serial)
            this.entries = entries;
    }

    async _readFolder(folder, state, serial) {
        if (serial !== this._serial)
            return [];

        const entries = [];
        try {
            const monitor = folder.monitor_directory(Gio.FileMonitorFlags.WATCH_MOVES, null);
            monitor.connect('changed', () => this._queueRefresh());
            this._monitors.push(monitor);

            const enumerator = await folder.enumerate_children_async(ATTRIBUTES,
                Gio.FileQueryInfoFlags.NONE, GLib.PRIORITY_LOW, null);
            const infos = await enumerator.next_files_async(MAX_ENTRIES, GLib.PRIORITY_LOW, null);

            for (const info of infos) {
                if (info.get_is_hidden() || ++state.count > MAX_ENTRIES)
                    continue;

                const child = folder.get_child(info.get_name());
                if (info.get_file_type() === Gio.FileType.DIRECTORY) {
                    // eslint-disable-next-line no-await-in-loop
                    const children = await this._readFolder(child, state, serial);
                    if (children.length > 0)
                        entries.push([info.get_name(), children]);
                } else if (this._filter(info)) {
                    entries.push([info.get_name(), child]);
                }
            }
        } catch (e) {
            if (!e.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.NOT_FOUND))
                console.warn(`Failed to read ${folder.get_path()}: ${e.message}`);
        }
        return entries.sort(([a], [b]) => compareNames(a, b));
    }
}
