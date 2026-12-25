// Keeps the icons in sync with the desktop folder, and handles input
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
import Graphene from 'gi://Graphene';
import Gtk from 'gi://Gtk?version=4.0';

import {gettext as _} from 'gettext';

import {DesktopWindow} from './desktopWindow.js';
import {RenamePopover, SettingsWindow, showError} from './dialogs.js';
import {FileOperations} from './fileOperations.js';
import {FILE_ATTRIBUTES, IconItem, IconSize, storePosition} from './iconItem.js';
import {Menus} from './menus.js';
import {ThumbnailLoader} from './thumbnails.js';
import {compareNames, getDesktopDir, getOptionalSettings, splitExtension} from './util.js';

const SETTINGS_SCHEMA = 'org.gnome.shell.desktop-icons';
const NAUTILUS_SCHEMA = 'org.gnome.nautilus.preferences';
const FILE_CHOOSER_SCHEMA = 'org.gtk.gtk4.Settings.FileChooser';

const REFRESH_DELAY = 150;
const SEARCH_TIMEOUT = 1500;
// How long to wait for a file to show up at the place it was dropped at
const TRASH_ATTRIBUTES = `${FILE_ATTRIBUTES},trash::item-count`;
const PENDING_POSITION_TIMEOUT = 60 * GLib.USEC_PER_SEC;

const S_IWOTH = 0o002;

const COPIED_FILES_TYPE = 'x-special/gnome-copied-files';
// Only used to move icons around, for those that aren't in the desktop folder
const INTERNAL_TYPE = 'application/x-gnome-shell-desktop-icon';

const DND_ACTIONS = Gdk.DragAction.COPY | Gdk.DragAction.MOVE;

function createFileListProvider(files) {
    return Gdk.ContentProvider.new_for_value(Gdk.FileList.new_from_array(files));
}

export class DesktopManager {
    constructor() {
        this.desktopDir = getDesktopDir();
        this.settings = new Gio.Settings({schema_id: SETTINGS_SCHEMA});
        this.shellSettings = new Gio.Settings({schema_id: 'org.gnome.shell'});
        this._nautilusSettings = getOptionalSettings(NAUTILUS_SCHEMA);
        this._fileChooserSettings = getOptionalSettings(FILE_CHOOSER_SCHEMA);

        this.thumbnailLoader = new ThumbnailLoader();
        this.operations = new FileOperations(
            e => this.showError(_('The operation failed'), e.message));

        this._windows = [];
        this._items = new Map();
        this._pendingPositions = new Map();
        this._refreshId = 0;
        this._refreshing = false;
        this._refreshAgain = false;
        this._folderMonitor = null;

        this._rubberBand = null;
        this._drag = null;
        this._renameUri = null;
        this._renamePopover = null;
        this._searchText = '';
        this._searchTimeoutId = 0;

        this.writableByOthers = false;
        this.trashEmpty = true;
        this._trash = Gio.File.new_for_uri('trash:///');

        this._menus = new Menus(this);

        this._connectSettings();
        this._monitorFolder();
        this._monitorTrash();
        this._refresh().catch(logError);
    }

    get iconSize() {
        return IconSize[this.settings.get_string('icon-size')];
    }

    get showLinkEmblem() {
        return this.settings.get_boolean('show-link-emblem');
    }

    get showThumbnails() {
        return this._nautilusSettings?.get_string('show-image-thumbnails') !== 'never';
    }

    get showDeletePermanently() {
        return this._nautilusSettings?.get_boolean('show-delete-permanently') ?? false;
    }

    get _singleClick() {
        return this._nautilusSettings?.get_string('click-policy') === 'single';
    }

    get _showHidden() {
        return this._fileChooserSettings?.get_boolean('show-hidden') ?? false;
    }

    _connectSettings() {
        this.settings.connect('changed::icon-size', () => {
            this._windows.forEach(w => w.updateGrid());
            this._items.forEach(i => i.updateIcon());
            this._placeItems();
        });
        this.settings.connect('changed::show-home', () => this._queueRefresh());
        this.settings.connect('changed::show-trash', () => this._queueRefresh());
        this.settings.connect('changed::show-link-emblem',
            () => this._items.forEach(i => i.updateIcon()));
        for (const key of ['keep-arranged', 'arrange-order', 'sort-special-folders']) {
            this.settings.connect(`changed::${key}`, () => {
                // Choosing an order arranges the icons once, even if they
                // are not kept like that
                if (key === 'arrange-order')
                    this._arrange();
                else
                    this._placeItems();
            });
        }

        this._nautilusSettings?.connect('changed::show-image-thumbnails',
            () => this._items.forEach(i => i.updateIcon()));
        this._fileChooserSettings?.connect('changed::show-hidden',
            () => this._queueRefresh());

        Gtk.IconTheme.get_for_display(Gdk.Display.get_default()).connect('changed',
            () => this._items.forEach(i => i.updateIcon(true)));
    }

    tryTo(callback) {
        try {
            callback();
        } catch (e) {
            this.showError(_('The operation failed'), e.message);
        }
    }

    showError(message, detail) {
        console.warn(`${message}: ${detail}`);
        const parent = this._windows.find(w => w.is_active) ?? this._windows[0];
        if (parent)
            showError(parent, message, detail);
    }

    showSettings() {
        new SettingsWindow(this.settings).present(null);
    }

    // Monitors

    setMonitors(monitors) {
        while (this._windows.length > monitors.length) {
            const window = this._windows.pop();
            window.removeAllItems();
            window.destroy();
        }

        monitors.forEach((monitor, i) => {
            if (this._windows[i]) {
                this._windows[i].setMonitor(monitor);
            } else {
                const window = new DesktopWindow(this, monitor);
                this._addControllers(window);
                this._windows.push(window);
                window.present();
            }
        });
        this._placeItems();
    }

    // The desktop folder

    _monitorFolder() {
        this._folderMonitor = this.desktopDir.monitor_directory(
            Gio.FileMonitorFlags.WATCH_MOVES, null);
        this._folderMonitor.connect('changed', (_monitor, file, otherFile, event) => {
            // There is another event when the changes are done
            if (event === Gio.FileMonitorEvent.CHANGED)
                return;
            // A position the file had here before may be in use by now
            if (event === Gio.FileMonitorEvent.MOVED_IN)
                storePosition(file, null);
            this._queueRefresh();
        });

        // Metadata, such as custom icons, is not a part of the files
        Gio.DBus.session.signal_subscribe('org.gtk.vfs.Metadata', 'org.gtk.vfs.Metadata',
            'AttributeChanged', '/org/gtk/vfs/metadata', null, Gio.DBusSignalFlags.NONE,
            () => this._queueRefresh());
    }

    _monitorTrash() {
        try {
            this._trashMonitor = this._trash.monitor_directory(Gio.FileMonitorFlags.NONE, null);
            this._trashMonitor.connect('changed', (_monitor, _file, _otherFile, event) => {
                console.debug(`Trash event ${event}`);
                // Reading the trash may change its own attributes
                if (event !== Gio.FileMonitorEvent.ATTRIBUTE_CHANGED &&
                    event !== Gio.FileMonitorEvent.CHANGED)
                    this._queueRefresh();
            });
        } catch (e) {
            console.warn(`Failed to watch the trash: ${e.message}`);
        }
    }

    _queueRefresh() {
        if (this._refreshId)
            return;

        this._refreshId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, REFRESH_DELAY, () => {
            this._refreshId = 0;
            this._refresh().catch(logError);
            return GLib.SOURCE_REMOVE;
        });
    }

    async _refresh() {
        if (this._refreshing) {
            this._refreshAgain = true;
            return;
        }

        this._refreshing = true;
        try {
            do {
                this._refreshAgain = false;
                // eslint-disable-next-line no-await-in-loop
                const entries = await this._readFolder();
                if (!this._refreshAgain)
                    this._updateItems(entries);
            } while (this._refreshAgain);
        } finally {
            this._refreshing = false;
        }
    }

    async _readFolder() {
        const entries = [];

        if (this.settings.get_boolean('show-home')) {
            const home = Gio.File.new_for_path(GLib.get_home_dir());
            const info = await home.query_info_async(FILE_ATTRIBUTES,
                Gio.FileQueryInfoFlags.NONE, GLib.PRIORITY_DEFAULT, null);
            entries.push({file: home, info, kind: 'home'});
        }

        if (this.settings.get_boolean('show-trash')) {
            try {
                const info = await this._trash.query_info_async(TRASH_ATTRIBUTES,
                    Gio.FileQueryInfoFlags.NONE, GLib.PRIORITY_DEFAULT, null);
                this.trashEmpty = info.get_attribute_uint32('trash::item-count') === 0;
                entries.push({file: this._trash, info, kind: 'trash'});
            } catch (e) {
                console.warn(`Failed to read the trash: ${e.message}`);
            }
        }

        try {
            const folderInfo = await this.desktopDir.query_info_async(FILE_ATTRIBUTES,
                Gio.FileQueryInfoFlags.NONE, GLib.PRIORITY_DEFAULT, null);
            this.writableByOthers =
                (folderInfo.get_attribute_uint32('unix::mode') & S_IWOTH) !== 0;

            const enumerator = await this.desktopDir.enumerate_children_async(FILE_ATTRIBUTES,
                Gio.FileQueryInfoFlags.NONE, GLib.PRIORITY_DEFAULT, null);
            while (true) {
                // eslint-disable-next-line no-await-in-loop
                const infos = await enumerator.next_files_async(100, GLib.PRIORITY_DEFAULT, null);
                if (infos.length === 0)
                    break;
                for (const info of infos) {
                    if (this._showHidden || !(info.get_is_hidden() || info.get_is_backup()))
                        entries.push({file: enumerator.get_child(info), info});
                }
            }
        } catch (e) {
            if (!e.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.NOT_FOUND))
                throw e;
        }
        return entries;
    }

    _updateItems(entries) {
        const uris = new Set(entries.map(({file}) => file.get_uri()));
        for (const [uri, item] of this._items) {
            if (!uris.has(uri)) {
                if (this._renamePopover?.get_parent() === item)
                    this._closeRenamePopover();
                item.destroyItem();
                this._items.delete(uri);
            }
        }

        for (const {file, info, kind} of entries) {
            const item = this._items.get(file.get_uri());
            if (item)
                item.setInfo(info);
            else
                this._items.set(file.get_uri(), new IconItem(this, file, info, kind));
        }

        const now = GLib.get_monotonic_time();
        for (const [name, {position, time}] of this._pendingPositions) {
            const item = this._items.get(this.desktopDir.get_child(name).get_uri());
            if (item) {
                item.position = null;
                item.dropPosition = position;
            }
            if (item || now - time > PENDING_POSITION_TIMEOUT)
                this._pendingPositions.delete(name);
        }

        this._placeItems();

        const newItem = this._items.get(this._renameUri);
        if (newItem) {
            this._renameUri = null;
            this._selectOnly(newItem);
            // The icon needs to have a place first
            GLib.timeout_add(GLib.PRIORITY_DEFAULT, 100, () => {
                this.rename(newItem);
                return GLib.SOURCE_REMOVE;
            });
        }
    }

    setPendingPosition(name, position) {
        this._pendingPositions.set(name, {position, time: GLib.get_monotonic_time()});
    }

    // Placement

    _getWindowFor([x, y]) {
        const windows = this._windows.filter(w => !w.isFull);
        return windows.find(w => w.containsPosition(x, y)) ??
            windows.sort((a, b) => a.getDistance(x, y) - b.getDistance(x, y))[0];
    }

    _placeAt(item, position, save) {
        const window = this._getWindowFor(position);
        if (!window) {
            item.window?.removeItem(item);
            return;
        }

        const cell = window.getClosestFreeCell(...position);
        window.addItem(item, cell);
        // When there is no room, keep the position for when there is again
        if (save)
            item.savePosition(window.getCellPosition(cell));
    }

    // The trash is in the last corner of the screen until it is moved. It goes
    // there first, so an icon with that position moves out of the way.
    _placeTrash() {
        const trash = [...this._items.values()].find(i => i.isTrash);
        const window = this._windows.find(w => w.monitor.primary) ?? this._windows[0];
        if (trash && !trash.position && !trash.dropPosition)
            window.addItem(trash, window.getFirstFreeCell('bottom-right'));
    }

    _placeAtCorner(item) {
        const primary = this._windows.find(w => w.monitor.primary);
        const window = [primary, ...this._windows].find(w => w && !w.isFull);
        if (!window) {
            item.window?.removeItem(item);
            return;
        }

        const cell = window.getFirstFreeCell(this.settings.get_string('start-corner'));
        window.addItem(item, cell);
        item.savePosition(window.getCellPosition(cell));
    }

    _placeItems() {
        if (this._windows.length === 0)
            return;
        if (this.settings.get_boolean('keep-arranged')) {
            this._arrange();
            return;
        }

        this._windows.forEach(w => w.clearCells());
        this._placeTrash();

        const items = [...this._items.values()].filter(
            i => !i.isTrash || i.position || i.dropPosition);
        items.filter(i => i.position).forEach(i => this._placeAt(i, i.position, false));
        items.filter(i => !i.position && i.dropPosition)
            .forEach(i => this._placeAt(i, i.dropPosition, true));
        items.filter(i => !i.position).sort((a, b) => compareNames(a.displayName, b.displayName))
            .forEach(i => this._placeAtCorner(i));
    }

    _placeInOrder(items) {
        if (this._windows.length === 0)
            return;

        this._windows.forEach(w => w.clearCells());
        if (!this.settings.get_boolean('sort-special-folders')) {
            this._placeTrash();
            const special = items.filter(i => i.isSpecial && i.position);
            special.forEach(i => this._placeAt(i, i.position, false));
            items = items.filter(i => !special.includes(i) && !i.isTrash);
        }
        items.forEach(i => this._placeAtCorner(i));
    }

    _arrange() {
        const byName = (a, b) => compareNames(a.displayName, b.displayName);
        const getKindOrder = i => [i.isSpecial, i.appInfo !== null, i.isDirectory, true].indexOf(true);
        const compare = {
            'name': byName,
            'descending-name': (a, b) => byName(b, a),
            'modified-time': (a, b) => a.modifiedTime - b.modifiedTime || byName(a, b),
            'size': (a, b) => a.size - b.size || byName(a, b),
            'kind': (a, b) => getKindOrder(a) - getKindOrder(b) ||
                compareNames(a.contentType, b.contentType) || byName(a, b),
        }[this.settings.get_string('arrange-order')];

        this._placeInOrder([...this._items.values()].sort(compare));
    }

    /** Closes the gaps between icons, keeping their order */
    tidyUp() {
        const corner = this.settings.get_string('start-corner');
        const signX = corner.endsWith('right') ? -1 : 1;
        const signY = corner.startsWith('bottom') ? -1 : 1;
        this._placeInOrder([...this._items.values()].filter(i => i.position).sort((a, b) =>
            signX * (a.position[0] - b.position[0]) ||
            signY * (a.position[1] - b.position[1])));
    }

    // Selection

    get selectedItems() {
        return [...this._items.values()].filter(i => i.selected);
    }

    get _selectedFiles() {
        return this.selectedItems.filter(i => !i.isSpecial);
    }

    get _cursorItem() {
        return [...this._items.values()].find(i => i.cursor) ?? null;
    }

    _setCursor(item) {
        this._items.forEach(i => (i.cursor = i === item));
    }

    _unselectAll() {
        this._items.forEach(i => (i.selected = false));
        this._setCursor(null);
    }

    _selectOnly(item) {
        this._items.forEach(i => (i.selected = i === item));
    }

    selectAll() {
        this._items.forEach(i => (i.selected = !i.isSpecial));
    }

    // Input

    _addControllers(window) {
        const {grid} = window;

        const click = new Gtk.GestureClick({button: 0});
        click.connect('pressed', (_gesture, nPress, x, y) => this._onPressed(window, click, nPress, x, y));
        click.connect('released', (_gesture, nPress, x, y) => this._onReleased(window, click, x, y));
        grid.add_controller(click);

        const rubberBand = new Gtk.GestureDrag({button: Gdk.BUTTON_PRIMARY});
        rubberBand.connect('drag-begin', (_gesture, x, y) => {
            if (window.getItemAt(x, y)) {
                rubberBand.set_state(Gtk.EventSequenceState.DENIED);
                return;
            }
            // Icons that are selected already stay so when adding to them
            this._rubberBand = {
                start: window.toGlobal(x, y),
                selected: new Set(this.selectedItems),
            };
        });
        rubberBand.connect('drag-update', (_gesture, dx, dy) => this._updateRubberBand(dx, dy));
        rubberBand.connect('drag-end', () => this._endRubberBand());
        rubberBand.connect('cancel', () => this._endRubberBand());
        grid.add_controller(rubberBand);

        const motion = new Gtk.EventControllerMotion();
        motion.connect('motion', (_controller, x, y) => {
            const isLink = this._singleClick && window.getItemAt(x, y);
            grid.set_cursor_from_name(isLink ? 'pointer' : null);
        });
        grid.add_controller(motion);

        const key = new Gtk.EventControllerKey();
        key.connect('key-pressed', (_controller, keyval, _keycode, state) =>
            this._onKeyPressed(window, key, keyval, state));
        grid.add_controller(key);

        this._addDragSource(window);
        this._addDropTarget(window);
        window.connect('map', () => grid.grab_focus());
    }

    _onPressed(window, gesture, nPress, x, y) {
        window.grid.grab_focus();
        this._setCursor(null);

        const button = gesture.get_current_button();
        const state = gesture.get_current_event_state();
        const toggle = (state & (Gdk.ModifierType.SHIFT_MASK | Gdk.ModifierType.CONTROL_MASK)) !== 0;
        const item = window.getItemAt(x, y);

        if (button === Gdk.BUTTON_SECONDARY) {
            if (item) {
                if (!item.selected)
                    this._selectOnly(item);
                this._menus.openItemMenu(item, x, y);
            } else {
                this._unselectAll();
                this._menus.openDesktopMenu(window, x, y);
            }
        } else if (button === Gdk.BUTTON_PRIMARY) {
            if (!item) {
                if (!toggle)
                    this._unselectAll();
            } else if (nPress === 1) {
                if (toggle)
                    item.selected = !item.selected;
                else if (!item.selected)
                    this._selectOnly(item);
            } else if (nPress === 2 && !toggle && !this._singleClick) {
                item.open(gesture.get_current_event_time());
            }
        }
    }

    // Not called when the press turns into a drag
    _onReleased(window, gesture, x, y) {
        const state = gesture.get_current_event_state();
        const item = window.getItemAt(x, y);
        if (gesture.get_current_button() !== Gdk.BUTTON_PRIMARY || !item || this._rubberBand?.rect ||
            state & (Gdk.ModifierType.SHIFT_MASK | Gdk.ModifierType.CONTROL_MASK))
            return;

        this._selectOnly(item);
        if (this._singleClick)
            item.open(gesture.get_current_event_time());
    }

    _updateRubberBand(dx, dy) {
        if (!this._rubberBand)
            return;

        const {start: [x, y], selected} = this._rubberBand;
        const rect = {
            x: Math.min(x, x + dx),
            y: Math.min(y, y + dy),
            width: Math.abs(dx),
            height: Math.abs(dy),
        };
        this._rubberBand.rect = rect;

        for (const window of this._windows) {
            const [localX, localY] = window.toLocal(rect.x, rect.y);
            const localRect = {...rect, x: localX, y: localY};
            window.setRubberBand(localRect);

            const touched = new Set(window.getItemsIn(localRect));
            for (const item of this._items.values()) {
                if (item.window === window)
                    item.selected = touched.has(item) || selected.has(item);
            }
        }
    }

    _endRubberBand() {
        this._rubberBand = null;
        this._windows.forEach(w => w.setRubberBand(null));
    }

    // Keyboard

    _onKeyPressed(window, controller, keyval, state) {
        const ctrl = (state & Gdk.ModifierType.CONTROL_MASK) !== 0;
        const shift = (state & Gdk.ModifierType.SHIFT_MASK) !== 0;
        const alt = (state & Gdk.ModifierType.ALT_MASK) !== 0;
        const items = this.selectedItems;
        const single = items.length === 1 ? items[0] : null;

        if (ctrl) {
            // Shortcuts work with any keyboard layout
            const key = this._getLatinKey(controller) ?? Gdk.keyval_to_lower(keyval);
            const callback = {
                [Gdk.KEY_a]: () => this.selectAll(),
                [Gdk.KEY_c]: () => this.copyToClipboard(false),
                [Gdk.KEY_x]: () => this.copyToClipboard(true),
                [Gdk.KEY_v]: () => this.paste(),
                [Gdk.KEY_z]: () => shift ? this.operations.redo() : this.operations.undo(),
                [Gdk.KEY_h]: () => this._fileChooserSettings?.set_boolean(
                    'show-hidden', !this._showHidden),
                [Gdk.KEY_n]: () => shift && this.createFolder(),
                [Gdk.KEY_plus]: () => this._changeIconSize(1),
                [Gdk.KEY_equal]: () => this._changeIconSize(1),
                [Gdk.KEY_KP_Add]: () => this._changeIconSize(1),
                [Gdk.KEY_minus]: () => this._changeIconSize(-1),
                [Gdk.KEY_KP_Subtract]: () => this._changeIconSize(-1),
                [Gdk.KEY_space]: () => {
                    const item = this._cursorItem;
                    if (item)
                        item.selected = !item.selected;
                },
            }[key];
            if (callback) {
                callback();
                return Gdk.EVENT_STOP;
            }
        }

        switch (keyval) {
        case Gdk.KEY_Left:
        case Gdk.KEY_Right:
        case Gdk.KEY_Up:
        case Gdk.KEY_Down:
            this._moveCursor(keyval, ctrl || shift);
            return Gdk.EVENT_STOP;
        case Gdk.KEY_Return:
        case Gdk.KEY_KP_Enter:
            if (alt && items.length > 0)
                this.operations.showProperties(items.map(i => i.uri));
            else
                items.forEach(i => i.open(controller.get_current_event_time()));
            return Gdk.EVENT_STOP;
        case Gdk.KEY_Delete:
        case Gdk.KEY_KP_Delete:
            if (shift)
                this.delete();
            else
                this.trash();
            return Gdk.EVENT_STOP;
        case Gdk.KEY_F2:
            if (single)
                this.rename(single);
            return Gdk.EVENT_STOP;
        case Gdk.KEY_F5:
            this._queueRefresh();
            return Gdk.EVENT_STOP;
        case Gdk.KEY_Escape:
            this._unselectAll();
            this._searchText = '';
            return Gdk.EVENT_STOP;
        case Gdk.KEY_space:
            if (single && !this._searchText) {
                this.operations.preview(single.uri);
                return Gdk.EVENT_STOP;
            }
            break;
        case Gdk.KEY_F10:
            if (!shift)
                break;
            // fall through
        case Gdk.KEY_Menu:
            this._openMenuFromKeyboard(window, items[0]);
            return Gdk.EVENT_STOP;
        }

        const character = Gdk.keyval_to_unicode(keyval);
        if (ctrl || alt || character < 32)
            return Gdk.EVENT_PROPAGATE;
        this._search(String.fromCodePoint(character));
        return Gdk.EVENT_STOP;
    }

    _getLatinKey(controller) {
        const event = controller.get_current_event();
        const [success, , keyvals] = Gdk.Display.get_default().map_keycode(event.get_keycode());
        if (!success)
            return null;
        return keyvals.find(k => k >= Gdk.KEY_a && k <= Gdk.KEY_z) ?? null;
    }

    _openMenuFromKeyboard(window, item) {
        if (item) {
            const [, point] = item.compute_point(item.window.grid, new Graphene.Point({
                x: item.get_width() / 2,
                y: item.get_height() / 2,
            }));
            this._menus.openItemMenu(item, point.x, point.y);
        } else {
            this._menus.openDesktopMenu(window,
                window.grid.get_width() / 2, window.grid.get_height() / 2);
        }
    }

    _changeIconSize(step) {
        const sizes = Object.keys(IconSize);
        const size = sizes[sizes.indexOf(this.settings.get_string('icon-size')) + step];
        if (size)
            this.settings.set_string('icon-size', size);
    }

    _moveCursor(keyval, extend) {
        const items = [...this._items.values()].filter(i => i.window);
        const getPosition = i => i.window.getCellPosition(i.cell);
        const current = this._cursorItem ?? this.selectedItems[0];

        let next;
        if (current) {
            const [axis, direction] = {
                [Gdk.KEY_Left]: [0, -1],
                [Gdk.KEY_Right]: [0, 1],
                [Gdk.KEY_Up]: [1, -1],
                [Gdk.KEY_Down]: [1, 1],
            }[keyval];
            const position = getPosition(current);
            const distance = i => {
                const other = getPosition(i);
                const along = Math.abs(other[axis] - position[axis]);
                const across = Math.abs(other[1 - axis] - position[1 - axis]);
                // Prefer icons in the same row or column
                return along + 2 * across;
            };
            next = items
                .filter(i => (getPosition(i)[axis] - position[axis]) * direction > 0)
                .sort((a, b) => distance(a) - distance(b))[0] ?? current;
        } else {
            next = items.sort((a, b) => {
                const [ax, ay] = getPosition(a);
                const [bx, by] = getPosition(b);
                return ax - bx || ay - by;
            })[0];
        }
        if (!next)
            return;

        if (extend)
            next.selected = true;
        else
            this._selectOnly(next);
        this._setCursor(next);
    }

    // Selects the icons with the typed text in their name
    _search(text) {
        if (this._searchTimeoutId)
            GLib.source_remove(this._searchTimeoutId);
        this._searchTimeoutId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, SEARCH_TIMEOUT, () => {
            this._searchTimeoutId = 0;
            this._searchText = '';
            return GLib.SOURCE_REMOVE;
        });

        this._searchText += text.toLowerCase();
        const matches = i => [i.fileName, i.displayName].some(
            name => name.toLowerCase().includes(this._searchText));
        const items = [...this._items.values()];
        if (items.some(matches))
            items.forEach(i => (i.selected = matches(i)));
    }

    // Drag and drop

    _addDragSource(window) {
        const source = new Gtk.DragSource({actions: DND_ACTIONS});
        source.connect('prepare', (_source, x, y) => {
            const item = window.getItemAt(x, y);
            if (!item)
                return null;

            if (!item.selected)
                this._selectOnly(item);
            this._drag = {item, x, y};

            const internal = Gdk.ContentProvider.new_for_bytes(INTERNAL_TYPE, new GLib.Bytes([0]));
            const files = this._selectedFiles.map(i => i.file);
            return files.length > 0
                ? Gdk.ContentProvider.new_union([internal, createFileListProvider(files)])
                : internal;
        });
        source.connect('drag-begin', () => this._setDragIcon(window, source));
        source.connect('drag-end', () => {
            this._drag = null;
            this._setDropPlace(null);
        });
        window.grid.add_controller(source);
    }

    _setDragIcon(window, source) {
        const {item, x, y} = this._drag;
        const width = item.get_width();
        const height = item.get_height();

        const snapshot = new Gtk.Snapshot();
        new Gtk.WidgetPaintable({widget: item}).snapshot(snapshot, width, height);

        const count = this.selectedItems.length - 1;
        if (count > 0) {
            const layout = window.grid.create_pango_layout(`+${count}`);
            const [textWidth, textHeight] = layout.get_pixel_size();
            const color = new Gdk.RGBA();
            color.parse('rgba(0, 0, 0, 0.7)');
            snapshot.append_color(color,
                new Graphene.Rect().init(0, 0, textWidth + 8, textHeight + 4));
            color.parse('white');
            snapshot.translate(new Graphene.Point({x: 4, y: 2}));
            snapshot.append_layout(layout, color);
        }

        const [, point] = window.grid.compute_point(item, new Graphene.Point({x, y}));
        source.set_icon(snapshot.to_paintable(null), Math.floor(point.x), Math.floor(point.y));
    }

    _addDropTarget(window) {
        const formats = Gdk.ContentFormats.parse(
            `${INTERNAL_TYPE} GdkFileList text/uri-list text/plain;charset=utf-8`);
        const target = new Gtk.DropTargetAsync({actions: DND_ACTIONS, formats});

        const onMotion = (_target, drop, x, y) => {
            const item = this._getDropItem(window, x, y);
            if (!item && this._drag)
                this._setDropPlace(window, x, y);
            else
                this._setDropPlace(null, 0, 0, item ?? {window, x, y});
            return this._getDropAction(drop);
        };
        target.connect('drag-enter', onMotion);
        target.connect('drag-motion', onMotion);
        target.connect('drag-leave', () => this._setDropPlace(null));
        target.connect('drop', (_target, drop, x, y) => {
            this._setDropPlace(null);
            this._onDrop(window, drop, x, y).catch(e => {
                drop.finish(0);
                this.showError(_('The operation failed'), e.message);
            });
            return true;
        });
        window.grid.add_controller(target);
    }

    // The compositor only leaves the copy action when Ctrl is pressed
    _getDropAction(drop) {
        return drop.get_actions() & Gdk.DragAction.MOVE
            ? Gdk.DragAction.MOVE
            : Gdk.DragAction.COPY;
    }

    // The icon that takes the dropped files, if there is any at that place
    _getDropItem(window, x, y) {
        const item = window.getItemAt(x, y);
        if (!item || (this._drag && (item.selected || this._selectedFiles.length === 0)))
            return null;
        return item.isDirectory || item.trusted ? item : null;
    }

    _getMovedPositions(window, x, y) {
        const {item} = this._drag;
        const [originX, originY] = item.window.getCellPosition(item.cell);
        const [targetX, targetY] = window.getCellPosition(
            window.getCellAt(...window.toGlobal(x, y)));
        return this.selectedItems.filter(i => i.window).map(i => {
            const [itemX, itemY] = i.window.getCellPosition(i.cell);
            return [i, [itemX + targetX - originX, itemY + targetY - originY]];
        });
    }

    // Highlights where icons would go to when they are dropped at the given
    // place, or the given target
    _setDropPlace(window, x, y, target = null) {
        const cells = new Map(this._windows.map(w => [w, []]));
        if (this.settings.get_boolean('show-drop-place')) {
            if (window) {
                for (const [, position] of this._getMovedPositions(window, x, y)) {
                    const place = this._windows.find(w => w.containsPosition(...position));
                    const cell = place?.getCellAt(...position);
                    const occupant = place?.getItemInCell(cell);
                    if (place && (!occupant || occupant.selected))
                        cells.get(place).push(cell);
                }
            } else if (target instanceof IconItem) {
                cells.get(target.window).push(target.cell);
            } else if (target) {
                const cell = target.window.getCellAt(...target.window.toGlobal(target.x, target.y));
                if (!target.window.getItemInCell(cell))
                    cells.get(target.window).push(cell);
            }
        }
        cells.forEach((list, w) => w.setDropCells(list));
    }

    async _onDrop(window, drop, x, y) {
        const target = this._getDropItem(window, x, y);
        const action = this._getDropAction(drop);

        if (this._drag && !target) {
            this._moveSelection(window, x, y);
            drop.finish(Gdk.DragAction.MOVE);
            return;
        }

        if (!drop.get_formats().contain_mime_type('text/uri-list') &&
            !drop.get_formats().contain_gtype(Gdk.FileList.$gtype)) {
            const text = await drop.read_value_async(String.$gtype ?? 'gchararray',
                GLib.PRIORITY_DEFAULT, null);
            drop.finish(Gdk.DragAction.COPY);
            await this._createTextFile(text, window.toGlobal(x, y));
            return;
        }

        const files = this._drag
            ? this._selectedFiles.map(i => i.file)
            : (await drop.read_value_async(Gdk.FileList.$gtype,
                GLib.PRIORITY_DEFAULT, null)).get_files();
        const uris = files.map(f => f.get_uri());
        if (uris.length === 0) {
            drop.finish(0);
            return;
        }

        if (target?.trusted) {
            drop.finish(Gdk.DragAction.COPY);
            target.open(Gdk.CURRENT_TIME, uris);
            return;
        }

        if (target?.isTrash) {
            drop.finish(action);
            this.operations.trash(uris);
            return;
        }

        const destination = target?.file ?? this.desktopDir;
        if (files.every(f => f.get_parent()?.equal(destination))) {
            drop.finish(0);
            return;
        }

        if (!target)
            this._setPendingPositions(files, window.toGlobal(x, y));

        if (action === Gdk.DragAction.MOVE && await this._isSameFilesystem(files[0], destination)) {
            this.operations.move(uris, destination.get_uri());
            drop.finish(Gdk.DragAction.MOVE);
        } else {
            this.operations.copy(uris, destination.get_uri());
            drop.finish(Gdk.DragAction.COPY);
        }
    }

    _setPendingPositions(files, position) {
        files.forEach(f => this.setPendingPosition(f.get_basename(), position));
    }

    async _isSameFilesystem(...files) {
        try {
            const [a, b] = await Promise.all(files.map(async file => {
                const info = await file.query_info_async('id::filesystem',
                    Gio.FileQueryInfoFlags.NONE, GLib.PRIORITY_DEFAULT, null);
                return info.get_attribute_string('id::filesystem');
            }));
            return a === b;
        } catch {
            // Not all kinds of files have one, copying is always safe
            return false;
        }
    }

    _moveSelection(window, x, y) {
        const moved = this._getMovedPositions(window, x, y);
        const items = new Set(moved.map(([item]) => item));

        this._windows.forEach(w => w.clearCells());
        for (const item of this._items.values()) {
            if (!items.has(item) && item.window)
                item.window.addItem(item, item.cell);
        }
        moved.forEach(([item, position]) => this._placeAt(item, position, true));

        if (this.settings.get_boolean('keep-arranged'))
            this._placeItems();
    }

    // Clipboard

    copyToClipboard(cut) {
        const files = this._selectedFiles.map(i => i.file);
        if (files.length === 0)
            return;

        const uris = files.map(f => f.get_uri());
        const contents = [cut ? 'cut' : 'copy', ...uris].join('\n');
        Gdk.Display.get_default().get_clipboard().set_content(Gdk.ContentProvider.new_union([
            Gdk.ContentProvider.new_for_bytes(COPIED_FILES_TYPE,
                new TextEncoder().encode(contents)),
            createFileListProvider(files),
        ]));
    }

    get canPaste() {
        const formats = Gdk.Display.get_default().get_clipboard().get_formats();
        return formats.contain_mime_type(COPIED_FILES_TYPE) ||
            formats.contain_mime_type('text/uri-list') ||
            formats.contain_gtype(Gdk.FileList.$gtype);
    }

    paste(position = null) {
        this._paste(position).catch(
            e => this.showError(_('The operation failed'), e.message));
    }

    async _paste(position) {
        if (!this.canPaste)
            return;

        const clipboard = Gdk.Display.get_default().get_clipboard();
        let action = 'copy';
        let uris;
        if (clipboard.get_formats().contain_mime_type(COPIED_FILES_TYPE)) {
            const [stream] = await clipboard.read_async([COPIED_FILES_TYPE],
                GLib.PRIORITY_DEFAULT, null);
            const output = Gio.MemoryOutputStream.new_resizable();
            await output.splice_async(stream,
                Gio.OutputStreamSpliceFlags.CLOSE_SOURCE | Gio.OutputStreamSpliceFlags.CLOSE_TARGET,
                GLib.PRIORITY_DEFAULT, null);
            const text = new TextDecoder().decode(output.steal_as_bytes().toArray());
            [action, ...uris] = text.split(/[\r\n\0]+/).filter(line => line);
        } else {
            const list = await clipboard.read_value_async(Gdk.FileList.$gtype,
                GLib.PRIORITY_DEFAULT, null);
            uris = list.get_files().map(f => f.get_uri());
        }
        if (uris.length === 0)
            return;

        if (position)
            this._setPendingPositions(uris.map(uri => Gio.File.new_for_uri(uri)), position);

        if (action === 'cut') {
            this.operations.move(uris, this.desktopDir.get_uri());
            clipboard.set_content(null);
        } else {
            this.operations.copy(uris, this.desktopDir.get_uri());
        }
    }

    // Operations

    trash() {
        const uris = this._selectedFiles.map(i => i.uri);
        if (uris.length > 0)
            this.operations.trash(uris);
    }

    delete() {
        const uris = this._selectedFiles.map(i => i.uri);
        if (uris.length > 0)
            this.operations.delete(uris);
    }

    rename(item) {
        if (!item.canRename || !item.window)
            return;

        this._closeRenamePopover();
        const {window} = item;
        const popover = new RenamePopover(item, item.cell[0] >= window.columns / 2,
            name => this.operations.rename(item.uri, name));
        this._renamePopover = popover;
        popover.connect('closed', () => {
            GLib.idle_add(GLib.PRIORITY_LOW, () => {
                if (this._renamePopover === popover)
                    this._closeRenamePopover();
                window.grid.grab_focus();
                return GLib.SOURCE_REMOVE;
            });
        });
        popover.open();
    }

    _closeRenamePopover() {
        const popover = this._renamePopover;
        this._renamePopover = null;
        popover?.unparent();
    }

    _getFreeFile(name) {
        const [base, extension] = splitExtension(name);
        let file = this.desktopDir.get_child(name);
        for (let i = 1; file.query_exists(null); i++)
            file = this.desktopDir.get_child(`${base} ${i}${extension}`);
        return file;
    }

    /**
     * @param {number[]?} position - where to put the folder
     * @param {string[]} uris - files to move to the folder
     */
    createFolder(position = null, uris = []) {
        this._createFile(_('Untitled Folder'), position, async folder => {
            await folder.make_directory_async(GLib.PRIORITY_DEFAULT, null);
            if (uris.length > 0)
                this.operations.move(uris, folder.get_uri());
        }).catch(e => this.showError(_('Folder Creation Failed'), e.message));
    }

    createFromTemplate(template, position) {
        this._createFile(template.get_basename(), position, file =>
            template.copy_async(file, Gio.FileCopyFlags.NONE, GLib.PRIORITY_DEFAULT, null, null))
            .catch(e => this.showError(_('Document Creation Failed'), e.message));
    }

    async _createFile(name, position, create) {
        const file = this._getFreeFile(name);
        if (position)
            this._setPendingPositions([file], position);
        this._renameUri = file.get_uri();
        await create(file);
    }

    async _createTextFile(text, position) {
        const isLink = /^https?:\/\/\S+$/.test(text.trim());
        let name = _('Dropped Text');
        if (isLink) {
            const link = text.trim().replaceAll('&', '&amp;').replaceAll('"', '&quot;');
            name = text.trim().split('/')[2];
            text = `<html><head><meta http-equiv="refresh" content="0; url=${link}"/></head></html>\n`;
        }

        const file = this._getFreeFile(`${name}${isLink ? '.html' : '.txt'}`);
        this._setPendingPositions([file], position);
        await file.replace_contents_bytes_async(new TextEncoder().encode(text), null, false,
            Gio.FileCreateFlags.NONE, null);
    }
}
