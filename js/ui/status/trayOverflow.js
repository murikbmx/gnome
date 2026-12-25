// The tray popup is based on the Tray Overflow extension.
// SPDX-License-Identifier: GPL-2.0-or-later

import Clutter from 'gi://Clutter';
import GObject from 'gi://GObject';
import Shell from 'gi://Shell';
import St from 'gi://St';

import * as Main from '../main.js';
import * as PanelMenu from '../panelMenu.js';
import * as PopupMenu from '../popupMenu.js';
import {LegacyTrayButton, StatusNotifierButton} from './statusNotifier/buttons.js';
import {StatusNotifierWatcher} from './statusNotifier/watcher.js';

const COLUMNS = 4;

export const TrayOverflowIndicator = GObject.registerClass(
class TrayOverflowIndicator extends PanelMenu.Button {
    constructor() {
        super(0.5, _('Tray Icons'));

        this.add_style_class_name('tray-overflow');
        this.add_child(new St.Icon({
            icon_name: 'pan-up-symbolic',
            style_class: 'system-status-icon',
        }));

        this._buttons = [];

        this._grid = new St.Widget({
            style_class: 'tray-overflow-grid',
            layout_manager: new Clutter.GridLayout(),
        });
        const section = new PopupMenu.PopupMenuSection();
        section.box.add_child(this._grid);
        this.menu.addMenuItem(section);
        this.menu.actor.add_style_class_name('tray-overflow-popup');
        this.menu.box.add_style_class_name('tray-overflow-menu');

        this._syncGrid();

        this._watcher = new StatusNotifierWatcher();
        this._watcher.connect('item-added',
            (watcher, item) => this._addButton(new StatusNotifierButton(item, this)));

        // Needs the style of the menu
        this._trayManager = null;
        if (Main.layoutManager._startingUp) {
            Main.layoutManager.connectObject('startup-complete',
                () => this._manageLegacyIcons(), this);
        } else {
            this._manageLegacyIcons();
        }
    }

    _manageLegacyIcons() {
        if (this._trayManager)
            return;

        this._trayManager = new Shell.TrayManager({
            bg_color: this.menu.box.get_theme_node().get_background_color(),
        });
        this._trayManager.connectObject(
            'tray-icon-added',
            (manager, icon) => this._addButton(new LegacyTrayButton(icon, this)),
            'tray-icon-removed',
            (manager, icon) => this._buttons.find(b => b.icon === icon)?.destroy(),
            this);
        this._trayManager.manage_screen(this);
    }

    _addButton(button) {
        this._buttons.push(button);
        button.connect('shown-changed', () => this._syncGrid());
        button.connect('destroy', () => {
            this._buttons = this._buttons.filter(b => b !== button);
            this._syncGrid();
        });
        this._syncGrid();
    }

    _syncGrid() {
        if (this._destroyed)
            return;

        const buttons = this._buttons.filter(b => b.shown);
        const current = this._grid.get_children();

        if (buttons.length !== current.length ||
            buttons.some((button, i) => button !== current[i])) {
            this._grid.remove_all_children();
            buttons.forEach((button, i) => {
                this._grid.layout_manager.attach(button,
                    i % COLUMNS, Math.floor(i / COLUMNS), 1, 1);
            });
        }

        this.visible = buttons.length > 0;
    }

    _onDestroy() {
        this._destroyed = true;
        this._trayManager?.disconnectObject(this);
        this._trayManager?.unmanage_screen();
        this._trayManager = null;
        this._watcher.destroy();
        this._buttons.forEach(b => b.destroy());
        super._onDestroy();
    }
});
