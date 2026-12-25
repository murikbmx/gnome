// The context menus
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
import GioUnix from 'gi://GioUnix';
import GLib from 'gi://GLib';
import Gtk from 'gi://Gtk?version=4.0';

import {gettext as _, ngettext} from 'gettext';

import {FolderMenu} from './folderMenu.js';
import {chooseFolder, showOpenWithDialog} from './dialogs.js';
import {createLaunchContext, launchTerminal, spawn, splitExtension} from './util.js';
import {isX11, setX11Title} from './x11.js';

// The same as in js/ui/desktopIcons.js
const MENU_TITLE = 'gnome-shell-desktop-icons-menu';
const SCRIPTS_DIR = ['nautilus', 'scripts'];

// A menu model together with the actions of its items
class Menu {
    constructor() {
        this.model = new Gio.Menu();
        this.actions = new Gio.SimpleActionGroup();
        this._section = null;
        this._actionCount = 0;
        this.addSeparator();
    }

    addSeparator() {
        // Empty sections don't show up
        this._section = new Gio.Menu();
        this.model.append_section(null, this._section);
    }

    _addAction(callback, enabled) {
        const name = `action${this._actionCount++}`;
        const action = new Gio.SimpleAction({name, enabled});
        action.connect('activate', () => callback());
        this.actions.add_action(action);
        return `menu.${name}`;
    }

    add(label, callback, enabled = true) {
        this._section.append(label, this._addAction(callback, enabled));
    }

    addSubmenu(label, model) {
        this._section.append_submenu(label, model);
    }

    // Adds the entries of a FolderMenu
    addFolder(label, entries, getName, callback) {
        const createModel = list => {
            const model = new Gio.Menu();
            for (const [name, content] of list) {
                // Underscores would be taken for mnemonics
                const text = (Array.isArray(content) ? name : getName(name)).replaceAll('_', '__');
                if (Array.isArray(content))
                    model.append_submenu(text, createModel(content));
                else
                    model.append(text, this._addAction(() => callback(content), true));
            }
            return model;
        };
        if (entries.length > 0)
            this.addSubmenu(label, createModel(entries));
    }
}

export class Menus {
    constructor(manager) {
        this._manager = manager;
        this._settingsActions = new Gio.SimpleActionGroup();
        for (const key of ['keep-arranged', 'sort-special-folders', 'arrange-order'])
            this._settingsActions.add_action(manager.settings.create_action(key));

        const templates = GLib.get_user_special_dir(GLib.UserDirectory.DIRECTORY_TEMPLATES);
        this._templates = new FolderMenu(templates ? Gio.File.new_for_path(templates) : null);
        this._scripts = new FolderMenu(
            Gio.File.new_for_path(GLib.build_filenamev([GLib.get_user_data_dir(), ...SCRIPTS_DIR])),
            info => info.get_attribute_boolean('access::can-execute'));
    }

    // The shell can't tell menus from other popups on X11. The submenus are
    // popovers of their own, in the one they belong to.
    _markMenus(widget) {
        if (widget instanceof Gtk.PopoverMenu)
            widget.connect('realize', () => setX11Title(widget.get_surface(), MENU_TITLE));

        for (let child = widget.get_first_child(); child; child = child.get_next_sibling())
            this._markMenus(child);
    }

    _popup(menu, window, x, y) {
        const {grid} = window;
        const popover = Gtk.PopoverMenu.new_from_model_full(menu.model,
            Gtk.PopoverMenuFlags.NESTED);
        popover.insert_action_group('menu', menu.actions);
        popover.insert_action_group('settings', this._settingsActions);
        popover.set({
            has_arrow: false,
            halign: Gtk.Align.START,
            position: Gtk.PositionType.BOTTOM,
            pointing_to: new Gdk.Rectangle({x, y, width: 1, height: 1}),
        });
        popover.connect('closed', () => {
            // The action of the chosen item only gets activated after this
            GLib.idle_add(GLib.PRIORITY_LOW, () => {
                grid.removePopover(popover);
                grid.grab_focus();
                return GLib.SOURCE_REMOVE;
            });
        });
        if (isX11())
            this._markMenus(popover);
        grid.addPopover(popover);
        popover.popup();
    }

    _launchPanel(id) {
        const appInfo = GioUnix.DesktopAppInfo.new(id);
        this._manager.tryTo(() => appInfo.launch([], createLaunchContext()));
    }

    openDesktopMenu(window, x, y) {
        const manager = this._manager;
        const {operations, desktopDir} = manager;
        const position = window.toGlobal(x, y);
        const menu = new Menu();

        menu.add(_('New Folder'), () => manager.createFolder(position));
        menu.addFolder(_('New Document'), this._templates.entries,
            name => splitExtension(name)[0],
            file => manager.createFromTemplate(file, position));

        menu.addSeparator();
        menu.add(_('Paste'), () => manager.paste(position), manager.canPaste);
        if (operations.canUndo)
            menu.add(_('Undo'), () => operations.undo());
        if (operations.canRedo)
            menu.add(_('Redo'), () => operations.redo());

        menu.addSeparator();
        menu.add(_('Select All'), () => manager.selectAll());

        menu.addSeparator();
        menu.add(_('Arrange Icons'), () => manager.tidyUp(),
            !manager.settings.get_boolean('keep-arranged'));
        menu.addSubmenu(_('Arrange By…'), this._createArrangeModel());

        menu.addSeparator();
        menu.add(_('Show Desktop in Files'), () => {
            Gio.AppInfo.launch_default_for_uri_async(desktopDir.get_uri(),
                createLaunchContext(), null, (o, res) => {
                    manager.tryTo(() => Gio.AppInfo.launch_default_for_uri_finish(res));
                });
        });
        menu.add(_('Open in Terminal'),
            () => manager.tryTo(() => launchTerminal(desktopDir.get_path())));

        menu.addSeparator();
        menu.add(_('Change Background…'),
            () => this._launchPanel('gnome-background-panel.desktop'));

        menu.addSeparator();
        menu.add(_('Desktop Icons Settings'), () => manager.showSettings());
        menu.add(_('Display Settings'),
            () => this._launchPanel('gnome-display-panel.desktop'));

        this._popup(menu, window, x, y);
    }

    _createArrangeModel() {
        const model = new Gio.Menu();
        const toggles = new Gio.Menu();
        toggles.append(_('Keep Arranged'), 'settings.keep-arranged');
        toggles.append(_('Arrange Home Folder Too'), 'settings.sort-special-folders');
        model.append_section(null, toggles);

        const order = new Gio.Menu();
        const add = (label, value) =>
            order.append(label, `settings.arrange-order::${value}`);
        add(_('Sort by Name'), 'name');
        add(_('Sort by Name Descending'), 'descending-name');
        add(_('Sort by Modified Time'), 'modified-time');
        add(_('Sort by Type'), 'kind');
        add(_('Sort by Size'), 'size');
        model.append_section(null, order);
        return model;
    }

    openItemMenu(item, x, y) {
        const manager = this._manager;
        const {operations} = manager;
        const {window} = item;
        const items = manager.selectedItems;
        const uris = items.map(i => i.uri);
        const count = items.length;
        const single = count === 1;
        const files = items.filter(i => !i.isSpecial);
        const onlyFiles = files.length === count;
        const menu = new Menu();

        menu.add(single ? _('Open') : _('Open All…'),
            () => items.forEach(i => i.open(Gdk.CURRENT_TIME)));

        if (single && item.isTrash) {
            menu.addSeparator();
            menu.add(_('Empty Trash…'), () => operations.emptyTrash(), !manager.trashEmpty);
            this._popup(menu, window, x, y);
            return;
        }

        if (!item.isSpecial) {
            menu.addFolder(_('Scripts'), this._scripts.entries,
                name => name, file => this._runScript(file, files));

            menu.addSeparator();
            menu.add(single
                ? _('Open With Other Application')
                : _('Open All With Other Application…'),
            () => showOpenWithDialog(window, items.map(i => i.file)));

            menu.addSeparator();
            if (single && item.canExecute && !item.isDirectory && !item.appInfo &&
                Gio.content_type_can_be_executable(item.contentType)) {
                menu.add(_('Run as a Program'),
                    () => manager.tryTo(() => spawn([item.file.get_path()])));
            }

            menu.addSeparator();
            menu.add(_('Cut'), () => manager.copyToClipboard(true), onlyFiles);
            menu.add(_('Copy'), () => manager.copyToClipboard(false), onlyFiles);
            if (single && item.canRename)
                menu.add(_('Rename…'), () => manager.rename(item));

            menu.addSeparator();
            menu.add(_('Move to Trash'), () => manager.trash(), onlyFiles);
            if (manager.showDeletePermanently)
                menu.add(_('Delete Permanently'), () => manager.delete(), onlyFiles);

            if (single && item.appInfo && !item.writableByOthers && !manager.writableByOthers) {
                menu.addSeparator();
                const {trusted} = item;
                menu.add(trusted ? _('Don’t Allow Launching') : _('Allow Launching'), () => {
                    item.setLaunchingAllowed(!trusted).catch(
                        e => manager.showError(_('Failed to change the permissions'), e.message));
                });
            }

            if (onlyFiles)
                this._addFileItems(menu, item, items);
        }

        menu.addSeparator();
        menu.add(single ? _('Properties') : _('Common Properties'),
            () => operations.showProperties(uris));

        menu.addSeparator();
        menu.add(single ? _('Show in Files') : _('Show All in Files'),
            () => operations.showItems(uris));
        if (single && item.isDirectory) {
            menu.add(_('Open in Terminal'),
                () => manager.tryTo(() => launchTerminal(item.file.get_path())));
        }

        this._popup(menu, window, x, y);
    }

    _addFileItems(menu, item, items) {
        const manager = this._manager;
        const {operations, desktopDir} = manager;
        const uris = items.map(i => i.uri);
        const count = items.length;

        menu.addSeparator();
        if (count === 1 && operations.canExtract(item.contentType)) {
            menu.add(_('Extract Here'), () => operations.extractHere(item.uri));
            menu.add(_('Extract To…'), () => chooseFolder(item.window, desktopDir,
                folder => operations.extract(item.uri, folder.get_uri())));
        }
        if (GLib.find_program_in_path('xdg-email') && items.every(i => !i.isDirectory)) {
            menu.add(_('Send to…'), () => manager.tryTo(() => spawn(
                ['xdg-email', ...items.flatMap(i => ['--attach', i.file.get_path()])])));
        }
        if (operations.canCompress) {
            const label = items.every(i => i.isDirectory)
                ? ngettext('Compress %d Folder', 'Compress %d Folders', count)
                : ngettext('Compress %d File', 'Compress %d Files', count);
            menu.add(label.replace('%d', count),
                () => operations.compress(uris, desktopDir.get_uri()));
        }
        menu.add(ngettext('New Folder With %d Item', 'New Folder With %d Items', count)
            .replace('%d', count), () => manager.createFolder(item.position, uris));
    }

    _runScript(file, items) {
        const list = values => values.map(v => `${v}\n`).join('');
        const paths = items.map(i => i.file.get_path());
        const desktopDir = this._manager.desktopDir;
        this._manager.tryTo(() => spawn([file.get_path(), ...paths], desktopDir.get_path(), {
            NAUTILUS_SCRIPT_SELECTED_FILE_PATHS: list(paths),
            NAUTILUS_SCRIPT_SELECTED_URIS: list(items.map(i => i.uri)),
            NAUTILUS_SCRIPT_CURRENT_URI: desktopDir.get_uri(),
        }));
    }
}
