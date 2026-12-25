// Loads thumbnails, and creates those that are missing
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
import GnomeDesktop from 'gi://GnomeDesktop?version=4.0';

const TIMEOUT = 5000;

Gio._promisify(GnomeDesktop.DesktopThumbnailFactory.prototype, 'generate_thumbnail_async');
Gio._promisify(GnomeDesktop.DesktopThumbnailFactory.prototype, 'save_thumbnail_async');
Gio._promisify(GnomeDesktop.DesktopThumbnailFactory.prototype, 'create_failed_thumbnail_async');

export class ThumbnailLoader {
    constructor() {
        this._factories = [
            GnomeDesktop.DesktopThumbnailSize.LARGE,
            GnomeDesktop.DesktopThumbnailSize.NORMAL,
        ].map(size => GnomeDesktop.DesktopThumbnailFactory.new(size));

        // Create one thumbnail at a time
        this._queue = Promise.resolve();
    }

    _lookup(uri, mtime) {
        for (const factory of this._factories) {
            const path = factory.lookup(uri, mtime);
            if (path)
                return path;
        }
        return null;
    }

    /**
     * @param {string} uri
     * @param {string} contentType
     * @param {number} mtime
     * @param {Gio.Cancellable} cancellable
     * @returns {Promise<string?>} the path of the thumbnail, if there is any
     */
    getThumbnail(uri, contentType, mtime, cancellable) {
        const [factory] = this._factories;
        const path = this._lookup(uri, mtime);
        if (path || factory.has_valid_failed_thumbnail(uri, mtime) ||
            !factory.can_thumbnail(uri, contentType, mtime))
            return Promise.resolve(path);

        const promise = this._queue.then(async () => {
            if (cancellable.is_cancelled())
                return null;
            await this._createThumbnail(uri, contentType, mtime);
            return this._lookup(uri, mtime);
        });
        this._queue = promise.catch(() => {});
        return promise;
    }

    async _createThumbnail(uri, contentType, mtime) {
        const [factory] = this._factories;

        const cancellable = new Gio.Cancellable();
        let timeoutId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, TIMEOUT, () => {
            timeoutId = 0;
            cancellable.cancel();
            return GLib.SOURCE_REMOVE;
        });

        try {
            const pixbuf = await factory.generate_thumbnail_async(uri, contentType, cancellable);
            await factory.save_thumbnail_async(pixbuf, uri, mtime, null);
        } catch (e) {
            console.debug(`Failed to create a thumbnail for ${uri}: ${e.message}`);
            await factory.create_failed_thumbnail_async(uri, mtime, null);
        } finally {
            if (timeoutId)
                GLib.source_remove(timeoutId);
        }
    }
}
