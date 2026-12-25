// The file operations, which are left to the file manager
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
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

import {createLaunchContext} from './util.js';

const UndoState = {
    NONE: 0,
    UNDO: 1,
    REDO: 2,
};

const OPERATIONS_NAME = 'org.gnome.Nautilus';
const OPERATIONS_PATH = '/org/gnome/Nautilus/FileOperations2';
const OPERATIONS_IFACE = 'org.gnome.Nautilus.FileOperations2';

const FILE_MANAGER_NAME = 'org.freedesktop.FileManager1';
const FILE_MANAGER_PATH = '/org/freedesktop/FileManager1';

const PREVIEWER_NAME = 'org.gnome.NautilusPreviewer';
const PREVIEWER_PATH = '/org/gnome/NautilusPreviewer';
const PREVIEWER_IFACE = 'org.gnome.NautilusPreviewer2';

const ARCHIVE_NAME = 'org.gnome.ArchiveManager1';
const ARCHIVE_PATH = '/org/gnome/ArchiveManager1';

export class FileOperations {
    constructor(onError) {
        this._onError = onError;
        this._operationsProxy = null;
        this._archiveTypes = null;

        this._watchUndoState().catch(logError);
        this._loadArchiveTypes().catch(
            e => console.debug(`No archive manager: ${e.message}`));
    }

    async _watchUndoState() {
        // There is nothing to undo when the file manager isn't running, so
        // there is no point in starting it.
        this._operationsProxy = await Gio.DBusProxy.new_for_bus(Gio.BusType.SESSION,
            Gio.DBusProxyFlags.DO_NOT_AUTO_START, null,
            OPERATIONS_NAME, OPERATIONS_PATH, OPERATIONS_IFACE, null);
    }

    async _loadArchiveTypes() {
        const reply = await Gio.DBus.session.call(ARCHIVE_NAME, ARCHIVE_PATH,
            ARCHIVE_NAME, 'GetSupportedTypes', new GLib.Variant('(s)', ['extract']),
            null, Gio.DBusCallFlags.NONE, -1, null);
        const [types] = reply.recursiveUnpack();
        this._archiveTypes = new Set(types.map(t => t['mime-type']));
    }

    get _undoState() {
        return this._operationsProxy?.get_cached_property('UndoStatus')?.unpack() ??
            UndoState.NONE;
    }

    get canUndo() {
        return this._undoState === UndoState.UNDO;
    }

    get canRedo() {
        return this._undoState === UndoState.REDO;
    }

    get canCompress() {
        return this._archiveTypes !== null;
    }

    canExtract(contentType) {
        return this._archiveTypes?.has(contentType) ?? false;
    }

    _call(name, path, iface, method, parameters) {
        Gio.DBus.session.call(name, path, iface, method, parameters, null,
            Gio.DBusCallFlags.NONE, GLib.MAXINT32, null).catch(e => {
            Gio.DBusError.strip_remote_error(e);
            this._onError(e);
        });
    }

    _callOperation(method, signature, args) {
        const platformData = {
            'parent-handle': new GLib.Variant('s', ''),
            'timestamp': new GLib.Variant('u', Gdk.CURRENT_TIME),
            'window-position': new GLib.Variant('s', 'center'),
        };
        this._call(OPERATIONS_NAME, OPERATIONS_PATH, OPERATIONS_IFACE, method,
            new GLib.Variant(`(${signature}a{sv})`, [...args, platformData]));
    }

    copy(uris, destination) {
        this._callOperation('CopyURIs', 'ass', [uris, destination]);
    }

    move(uris, destination) {
        this._callOperation('MoveURIs', 'ass', [uris, destination]);
    }

    rename(uri, name) {
        this._callOperation('RenameURI', 'ss', [uri, name]);
    }

    trash(uris) {
        this._callOperation('TrashURIs', 'as', [uris]);
    }

    emptyTrash() {
        this._callOperation('EmptyTrash', 'b', [true]);
    }

    delete(uris) {
        this._callOperation('DeleteURIs', 'as', [uris]);
    }

    undo() {
        this._callOperation('Undo', '', []);
    }

    redo() {
        this._callOperation('Redo', '', []);
    }

    _callFileManager(method, uris) {
        const handler = Gio.AppInfo.get_default_for_type('inode/directory', false);
        const startupId = handler
            ? createLaunchContext().get_startup_notify_id(handler,
                uris.map(uri => Gio.File.new_for_uri(uri)))
            : null;
        this._call(FILE_MANAGER_NAME, FILE_MANAGER_PATH, FILE_MANAGER_NAME, method,
            new GLib.Variant('(ass)', [uris, startupId ?? '']));
    }

    showProperties(uris) {
        this._callFileManager('ShowItemProperties', uris);
    }

    showItems(uris) {
        this._callFileManager('ShowItems', uris);
    }

    preview(uri) {
        this._call(PREVIEWER_NAME, PREVIEWER_PATH, PREVIEWER_IFACE, 'ShowFile',
            new GLib.Variant('(ssbs)', [uri, '', true, '']));
    }

    extract(uri, destination) {
        this._call(ARCHIVE_NAME, ARCHIVE_PATH, ARCHIVE_NAME, 'Extract',
            new GLib.Variant('(ssb)', [uri, destination, true]));
    }

    extractHere(uri) {
        this._call(ARCHIVE_NAME, ARCHIVE_PATH, ARCHIVE_NAME, 'ExtractHere',
            new GLib.Variant('(sb)', [uri, true]));
    }

    compress(uris, destination) {
        this._call(ARCHIVE_NAME, ARCHIVE_PATH, ARCHIVE_NAME, 'Compress',
            new GLib.Variant('(assb)', [uris, destination, true]));
    }
}
