// Adapted from ArcMenu, https://gitlab.com/arcmenu/ArcMenu
// Copyright (C) Andrew Zaech and the ArcMenu contributors
// SPDX-License-Identifier: GPL-2.0-or-later

import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import GObject from 'gi://GObject';
import St from 'gi://St';

import {AppMenu} from '../appMenu.js';
import * as Main from '../main.js';
import * as PopupMenu from '../popupMenu.js';
import * as SystemActions from '../../misc/systemActions.js';

Gio._promisify(Gio.File.prototype, 'copy_async');
Gio._promisify(Gio.File.prototype, 'delete_async');
Gio._promisify(Gio.File.prototype, 'set_attributes_async');

export const POWER_ACTIONS = {
    session: [
        {
            property: 'can-lock-screen',
            icon: 'changes-prevent-symbolic',
            getLabel: () => C_('action', 'Lock Screen'),
            activate: actions => actions.activateLockScreen(),
        },
        {
            property: 'can-logout',
            icon: 'system-log-out-symbolic',
            getLabel: () => _('Log Out…'),
            activate: actions => actions.activateLogout(),
        },
    ],
    system: [
        {
            property: 'can-suspend',
            icon: 'media-playback-pause-symbolic',
            getLabel: () => _('Suspend'),
            activate: actions => actions.activateSuspend(),
        },
        {
            property: 'can-restart',
            icon: 'system-reboot-symbolic',
            getLabel: () => _('Restart…'),
            activate: actions => actions.activateRestart(),
        },
        {
            property: 'can-power-off',
            icon: 'system-shutdown-symbolic',
            getLabel: () => _('Power Off…'),
            activate: actions => actions.activatePowerOff(),
        },
    ],
};

/**
 * A menu manager that doesn't switch between menus on hover
 */
export class MenuManager extends PopupMenu.PopupMenuManager {
    _changeMenu() {
    }
}

/**
 * Let an item keep its highlight while a menu that belongs to it is open
 *
 * @param {PopupMenu.PopupMenu} menu - the menu
 * @param {St.Widget} source - the item
 */
function trackSource(menu, source) {
    menu.connect('open-state-changed', (_menu, open) => {
        if (open)
            source.add_style_pseudo_class('selected');
        else
            source.remove_style_pseudo_class('selected');
    });
}

export class PowerMenu extends PopupMenu.PopupMenu {
    constructor(sourceActor) {
        super(sourceActor, 0.5, St.Side.BOTTOM);

        this.actor.add_style_class_name('start-menu start-menu-popup');
        Main.uiGroup.add_child(this.actor);
        this.actor.hide();

        this._systemActions = SystemActions.getDefault();

        this._addSection(_('Session'), POWER_ACTIONS.session);
        this._addSection(_('System'), POWER_ACTIONS.system);

        trackSource(this, sourceActor);
    }

    _addSection(title, actions) {
        const header = new PopupMenu.PopupMenuItem(title, {
            reactive: false,
            can_focus: false,
            style_class: 'start-menu-section-header',
        });
        this.addMenuItem(header);

        const items = actions.map(({property, icon, getLabel, activate}) => {
            const item = new PopupMenu.PopupImageMenuItem(getLabel(), icon);
            item.connect('activate', () => activate(this._systemActions));
            this.addMenuItem(item);

            this._systemActions.bind_property(property, item, 'visible',
                GObject.BindingFlags.DEFAULT | GObject.BindingFlags.SYNC_CREATE);
            item.connect('notify::visible', () => updateHeader());
            return item;
        });

        const updateHeader = () => {
            header.visible = items.some(item => item.visible);
        };
        updateHeader();
    }

    open(params) {
        this._systemActions.forceUpdate();
        return super.open(params);
    }

    _onKeyPress() {
        // The button already handles activation
        return Clutter.EVENT_PROPAGATE;
    }
}

/**
 * The menu shown when right-clicking the start button
 */
export class ButtonMenu extends PopupMenu.PopupMenu {
    constructor(sourceActor) {
        super(sourceActor, 0.5, St.Side.TOP);

        this.actor.add_style_class_name('app-menu start-menu-popup');
        Main.uiGroup.add_child(this.actor);
        this.actor.hide();

        this._systemActions = SystemActions.getDefault();

        this.addSettingsAction(_('Menu Settings'), 'gnome-applications-panel.desktop');

        const powerItem = new PopupMenu.PopupSubMenuMenuItem(C_('title', 'Power Off'));
        this.addMenuItem(powerItem);
        this._addPowerActions(powerItem.menu, POWER_ACTIONS.system);
        powerItem.menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());
        this._addPowerActions(powerItem.menu, POWER_ACTIONS.session);

        this.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());

        this.addAction(_('Activities Overview'), () => Main.overview.toggle());
        this.addAction(_('Show Desktop'), () => this._showDesktop());
    }

    _addPowerActions(menu, actions) {
        for (const {property, getLabel, activate} of actions) {
            const item = menu.addAction(getLabel(), () => activate(this._systemActions));
            this._systemActions.bind_property(property, item, 'visible',
                GObject.BindingFlags.DEFAULT | GObject.BindingFlags.SYNC_CREATE);
        }
    }

    _showDesktop() {
        const workspace = global.workspace_manager.get_active_workspace();
        const windows = workspace.list_windows().filter(
            w => w.showing_on_its_workspace() && !w.skip_taskbar);
        global.display.sort_windows_by_stacking(windows).forEach(w => w.minimize());
    }

    _onKeyPress() {
        return Clutter.EVENT_PROPAGATE;
    }
}

/**
 * The context menu of applications in the start menu
 */
export class StartAppMenu extends AppMenu {
    constructor(sourceActor, pinnedApps) {
        super(sourceActor, St.Side.TOP, {
            favoritesSection: true,
            showSingleWindows: true,
        });

        this._pinnedApps = pinnedApps;

        this.actor.add_style_class_name('start-menu start-menu-popup');
        Main.uiGroup.add_child(this.actor);
        this.actor.hide();

        this._desktopItem = this.addAction('', () => {
            this._toggleDesktopShortcut().catch(logError);
        });
        this.moveMenuItem(this._desktopItem,
            this._getMenuItems().indexOf(this._toggleFavoriteItem));

        this._pinItem = this.addAction('',
            () => this._pinnedApps.toggle(this._app.get_id()));
        this.moveMenuItem(this._pinItem,
            this._getMenuItems().indexOf(this._toggleFavoriteItem) + 1);

        this._pinnedApps.connectObject('changed',
            () => this._updatePinItem(), this.actor);

        trackSource(this, sourceActor);
    }

    setApp(app) {
        super.setApp(app);

        if (app)
            this._updatePinItem();
    }

    /**
     * @param {PopupMenu.PopupBaseMenuItem} item - an activated item
     * @returns {bool} whether the item leaves the start menu open
     */
    keepsStartMenuOpen(item) {
        return item === this._pinItem ||
            item === this._toggleFavoriteItem ||
            item === this._desktopItem;
    }

    open(params) {
        this._updateDesktopItem().catch(logError);
        return super.open(params);
    }

    _updatePinItem() {
        this._pinItem.visible = this._pinnedApps.writable;
        this._pinItem.label.text = this._pinnedApps.includes(this._app.get_id())
            ? _('Unpin from Start')
            : _('Pin to Start');
    }

    _getDesktopShortcut() {
        const path = this._app?.app_info?.get_filename();
        const desktopDir = GLib.get_user_special_dir(GLib.UserDirectory.DIRECTORY_DESKTOP);
        if (!path || !desktopDir)
            return null;

        return Gio.File.new_for_path(
            GLib.build_filenamev([desktopDir, GLib.path_get_basename(path)]));
    }

    async _hasDesktopShortcut(file) {
        try {
            await file.query_info_async(Gio.FILE_ATTRIBUTE_STANDARD_TYPE,
                Gio.FileQueryInfoFlags.NOFOLLOW_SYMLINKS, GLib.PRIORITY_DEFAULT, null);
            return true;
        } catch {
            return false;
        }
    }

    async _updateDesktopItem() {
        const file = this._getDesktopShortcut();
        this._desktopItem.visible = file !== null;
        this._desktopItem.label.text = _('Create Desktop Shortcut');

        if (file && await this._hasDesktopShortcut(file))
            this._desktopItem.label.text = _('Delete Desktop Shortcut');
    }

    async _toggleDesktopShortcut() {
        const file = this._getDesktopShortcut();
        if (!file)
            return;

        if (await this._hasDesktopShortcut(file)) {
            await file.delete_async(GLib.PRIORITY_DEFAULT, null);
            return;
        }

        const source = Gio.File.new_for_path(this._app.app_info.get_filename());
        await source.copy_async(file, Gio.FileCopyFlags.NONE,
            GLib.PRIORITY_DEFAULT, null, null);

        // Desktop icons only launch files that are executable and trusted
        const info = await file.query_info_async(Gio.FILE_ATTRIBUTE_UNIX_MODE,
            Gio.FileQueryInfoFlags.NONE, GLib.PRIORITY_DEFAULT, null);
        const mode = info.get_attribute_uint32(Gio.FILE_ATTRIBUTE_UNIX_MODE);
        info.set_attribute_uint32(Gio.FILE_ATTRIBUTE_UNIX_MODE, mode | 0o100);
        info.set_attribute_string('metadata::trusted', 'true');
        await file.set_attributes_async(info,
            Gio.FileQueryInfoFlags.NONE, GLib.PRIORITY_DEFAULT, null);
    }

    _onKeyPress() {
        return Clutter.EVENT_PROPAGATE;
    }
}

/**
 * The context menu of files found by search
 */
export class FileMenu extends PopupMenu.PopupMenu {
    constructor(sourceActor, path) {
        super(sourceActor, 0.5, St.Side.TOP);

        this.actor.add_style_class_name('app-menu start-menu start-menu-popup');
        Main.uiGroup.add_child(this.actor);
        this.actor.hide();

        this.addAction(_('Open Folder Location'), event => {
            const context = global.create_app_launch_context(event.get_time(), -1);
            Gio.AppInfo.launch_default_for_uri_async(
                Gio.File.new_for_path(path).get_uri(), context, null, (o, res) => {
                    try {
                        Gio.AppInfo.launch_default_for_uri_finish(res);
                    } catch (e) {
                        Main.notifyError(_('Failed to open folder'), e.message);
                    }
                });
        });

        trackSource(this, sourceActor);
    }

    keepsStartMenuOpen() {
        return false;
    }

    _onKeyPress() {
        return Clutter.EVENT_PROPAGATE;
    }
}
