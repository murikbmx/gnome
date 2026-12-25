// The dialogs, and the popover to rename files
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
import GObject from 'gi://GObject';
import Gio from 'gi://Gio';
import Gtk from 'gi://Gtk?version=4.0';

import {gettext as _} from 'gettext';

import {createLaunchContext, splitExtension} from './util.js';

/**
 * @param {Gtk.Window} parent
 * @param {string} message
 * @param {string} detail
 */
export function showError(parent, message, detail) {
    new Gtk.AlertDialog({message, detail, modal: true}).show(parent);
}

/**
 * Lets the user choose an application to open files with
 *
 * @param {Gtk.Window} parent
 * @param {Gio.File[]} files
 */
export function showOpenWithDialog(parent, files) {
    const dialog = Gtk.AppChooserDialog.new(parent,
        Gtk.DialogFlags.MODAL | Gtk.DialogFlags.USE_HEADER_BAR, files[0]);
    dialog.connect('response', (_dialog, response) => {
        const appInfo = dialog.get_app_info();
        dialog.destroy();
        if (response !== Gtk.ResponseType.OK || !appInfo)
            return;

        try {
            appInfo.launch(files, createLaunchContext());
        } catch (e) {
            showError(parent, _('Can’t open the file'), e.message);
        }
    });
    dialog.present();
}

/**
 * Lets the user choose a folder
 *
 * @param {Gtk.Window} parent
 * @param {Gio.File} initialFolder
 * @param {Function} callback - gets the folder
 */
export function chooseFolder(parent, initialFolder, callback) {
    const dialog = new Gtk.FileDialog({
        title: _('Select Extract Destination'),
        initial_folder: initialFolder,
        modal: true,
    });
    dialog.select_folder(parent, null, (o, res) => {
        try {
            callback(dialog.select_folder_finish(res));
        } catch (e) {
            if (!e.matches?.(Gtk.DialogError, Gtk.DialogError.DISMISSED))
                showError(parent, _('No Extraction Folder'), e.message);
        }
    });
}

export class RenamePopover extends Gtk.Popover {
    static {
        GObject.registerClass({
            GTypeName: 'DesktopIconsRenamePopover',
        }, this);
    }

    /**
     * @param {IconItem} item
     * @param {boolean} onLeft - whether to open to the left of the icon
     * @param {Function} callback - gets the new name
     */
    constructor(item, onLeft, callback) {
        super({
            has_arrow: false,
            position: onLeft ? Gtk.PositionType.LEFT : Gtk.PositionType.RIGHT,
        });

        this._item = item;
        this._callback = callback;

        const box = new Gtk.Box({
            orientation: Gtk.Orientation.VERTICAL,
            spacing: 6,
            margin_top: 6,
            margin_bottom: 6,
            margin_start: 6,
            margin_end: 6,
        });
        this.child = box;

        const label = new Gtk.Label({
            label: item.isDirectory ? _('Folder name') : _('File name'),
            halign: Gtk.Align.START,
        });
        box.append(label);

        const row = new Gtk.Box({spacing: 6});
        box.append(row);

        this._entry = new Gtk.Entry({text: item.fileName, width_chars: 24});
        label.mnemonic_widget = this._entry;
        this._entry.connect('changed', () => this._validate());
        this._entry.connect('activate', () => this._rename());
        row.append(this._entry);

        this._button = new Gtk.Button({
            label: _('Rename'),
            css_classes: ['suggested-action'],
        });
        this._button.connect('clicked', () => this._rename());
        row.append(this._button);

        this._validate();
        this.set_parent(item);
    }

    open() {
        this.popup();
        this._entry.grab_focus();

        const {fileName, isDirectory} = this._item;
        const base = isDirectory ? fileName : splitExtension(fileName)[0];
        // The entry counts characters, not UTF-16 code units
        this._entry.select_region(0, [...base].length);
    }

    _validate() {
        const name = this._entry.text;
        this._button.sensitive = name !== '' && name !== '.' && name !== '..' &&
            !name.includes('/') && (name === this._item.fileName ||
            !this._item.file.get_parent().get_child(name).query_exists(null));
    }

    _rename() {
        if (!this._button.sensitive)
            return;

        const name = this._entry.text;
        this.popdown();
        if (name !== this._item.fileName)
            this._callback(name);
    }
}

/**
 * @param {Gio.Settings} settings
 */
export class SettingsWindow extends Adw.PreferencesDialog {
    static {
        GObject.registerClass({
            GTypeName: 'DesktopIconsSettingsWindow',
        }, this);
    }

    constructor(settings) {
        super({title: _('Desktop Icons Settings')});

        const group = new Adw.PreferencesGroup();
        const page = new Adw.PreferencesPage();
        page.add(group);
        this.add(page);

        const addChoice = (key, title, choices) => {
            const row = new Adw.ComboRow({
                title,
                model: Gtk.StringList.new(Object.values(choices)),
                selected: Object.keys(choices).indexOf(settings.get_string(key)),
            });
            row.connect('notify::selected',
                () => settings.set_string(key, Object.keys(choices)[row.selected]));
            group.add(row);
        };
        const addSwitch = (key, title) => {
            const row = new Adw.SwitchRow({title});
            settings.bind(key, row, 'active', Gio.SettingsBindFlags.DEFAULT);
            group.add(row);
        };

        addChoice('icon-size', _('Icon size'), {
            'tiny': _('Tiny'),
            'small': _('Small'),
            'standard': _('Standard'),
            'large': _('Large'),
        });
        addChoice('start-corner', _('Corner for new icons'), {
            'top-left': _('Top left'),
            'top-right': _('Top right'),
            'bottom-left': _('Bottom left'),
            'bottom-right': _('Bottom right'),
        });
        addSwitch('show-home', _('Show the home folder'));
        addSwitch('show-trash', _('Show the trash'));
        addSwitch('show-link-emblem', _('Add an emblem to links'));
        addSwitch('show-drop-place', _('Highlight the drop place'));
    }
}
