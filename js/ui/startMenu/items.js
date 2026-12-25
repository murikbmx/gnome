// Adapted from ArcMenu, https://gitlab.com/arcmenu/ArcMenu
// Copyright (C) Andrew Zaech and the ArcMenu contributors
// SPDX-License-Identifier: GPL-2.0-or-later

import AccountsService from 'gi://AccountsService';
import Clutter from 'gi://Clutter';
import GLib from 'gi://GLib';
import GObject from 'gi://GObject';
import Graphene from 'gi://Graphene';
import Pango from 'gi://Pango';
import Shell from 'gi://Shell';
import St from 'gi://St';

import * as BoxPointer from '../boxpointer.js';
import * as DND from '../dnd.js';
import * as Main from '../main.js';
import {FileMenu, PowerMenu, StartAppMenu} from './menus.js';
import {Avatar} from '../userWidget.js';

const APP_ICON_SIZE = 32;
const BUTTON_ICON_SIZE = 16;
const AVATAR_SIZE = 32;
const DRAG_TIMEOUT_THRESHOLD = 400;
const LONG_PRESS_TIMEOUT = 600;

/** @enum {number} */
export const DisplayType = {
    LIST: 0,
    GRID: 1,
    BUTTON: 2,
};

/**
 * Base class of everything that can be activated in the menu
 */
export const Item = GObject.registerClass(
class StartMenuItem extends St.Button {
    _init(view, displayType, params) {
        super._init({
            can_focus: true,
            track_hover: true,
            reactive: true,
            button_mask: St.ButtonMask.PRIMARY | St.ButtonMask.MIDDLE,
            pivot_point: new Graphene.Point({x: 0.5, y: 0.5}),
            ...params,
        });
        this.add_style_class_name('start-menu-item');

        this._view = view;
        this.displayType = displayType;
        this.description = null;
        this.closesMenu = true;
        this._label = null;
        this._hasContextMenu = false;
        this._longPressId = 0;

        this._box = new St.BoxLayout({
            style_class: 'start-menu-item-box',
            orientation: displayType === DisplayType.GRID
                ? Clutter.Orientation.VERTICAL
                : Clutter.Orientation.HORIZONTAL,
            x_expand: true,
            y_expand: true,
        });
        this.set_child(this._box);

        if (displayType === DisplayType.GRID)
            this.add_style_class_name('grid');
        else if (displayType === DisplayType.BUTTON)
            this.add_style_class_name('shortcut');

        this.connect('notify::hover', () => this._view.itemHoverChanged(this));
        this.connect('clicked', () => this._onClicked());
        this.connect('destroy', () => this._cancelLongPress());
    }

    get tooltipText() {
        if (this.displayType === DisplayType.BUTTON)
            return this.accessible_name;

        const ellipsized = this._label?.clutter_text.get_layout().is_ellipsized();
        return [ellipsized ? this._label.text : null, this.description]
            .filter(t => t).join('\n');
    }

    _addIcon(icon) {
        icon.y_align = Clutter.ActorAlign.CENTER;
        if (this.displayType === DisplayType.GRID)
            icon.x_align = Clutter.ActorAlign.CENTER;

        this._box.add_child(icon);
    }

    _addLabel(text) {
        this._label = new St.Label({
            text,
            style_class: 'start-menu-item-label',
            x_expand: true,
            y_expand: true,
            x_align: Clutter.ActorAlign.FILL,
            y_align: Clutter.ActorAlign.CENTER,
        });
        this.label_actor = this._label;
        this._box.add_child(this._label);

        if (this.displayType === DisplayType.GRID) {
            this._label.clutter_text.set({
                line_wrap: true,
                line_wrap_mode: Pango.WrapMode.WORD_CHAR,
                ellipsize: Pango.EllipsizeMode.END,
            });
        }
    }

    _enableContextMenu() {
        this._hasContextMenu = true;
        this.connect('popup-menu', () => this.popupMenu(true));
    }

    _startLongPress() {
        this._cancelLongPress();
        if (!this._hasContextMenu)
            return;

        this._longPressId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, LONG_PRESS_TIMEOUT, () => {
            this._longPressId = 0;
            this.fake_release();
            this.popupMenu();
            return GLib.SOURCE_REMOVE;
        });
        GLib.Source.set_name_by_id(this._longPressId, '[gnome-shell] StartMenuItem long press');
    }

    _cancelLongPress() {
        if (this._longPressId)
            GLib.source_remove(this._longPressId);
        this._longPressId = 0;
    }

    vfunc_button_press_event(event) {
        const ret = super.vfunc_button_press_event(event);

        if (event.get_button() === Clutter.BUTTON_PRIMARY) {
            this._startLongPress();
        } else if (event.get_button() === Clutter.BUTTON_SECONDARY && this._hasContextMenu) {
            this.popupMenu();
            return Clutter.EVENT_STOP;
        }

        return ret;
    }

    vfunc_button_release_event(event) {
        this._cancelLongPress();
        return super.vfunc_button_release_event(event);
    }

    vfunc_touch_event(event) {
        const ret = super.vfunc_touch_event(event);

        if (event.type() === Clutter.EventType.TOUCH_BEGIN)
            this._startLongPress();
        else if (event.type() !== Clutter.EventType.TOUCH_UPDATE)
            this._cancelLongPress();

        return ret;
    }

    vfunc_leave_event(event) {
        this._cancelLongPress();
        return super.vfunc_leave_event(event);
    }

    _createContextMenu() {
        return null;
    }

    popupMenu(focusFirst = false) {
        if (!this._contextMenu) {
            this._contextMenu = this._createContextMenu();
            if (!this._contextMenu)
                return;

            const menu = this._contextMenu;
            menu.connect('activate', (_, item) => {
                if (!menu.keepsStartMenuOpen(item))
                    this._view.closeMenu();
            });
            this.connect('destroy', () => menu.destroy());
            this._view.contextMenuManager.addMenu(menu);
        }

        this._view.hideTooltip();
        this._contextMenu.open(BoxPointer.PopupAnimation.FULL);
        if (focusFirst)
            this._contextMenu.actor.navigate_focus(null, St.DirectionType.TAB_FORWARD, false);
    }

    _onClicked() {
        const event = Clutter.get_current_event();
        const state = event?.get_state() ?? 0;
        const isCtrlPressed = (state & Clutter.ModifierType.CONTROL_MASK) !== 0;

        this._view.hideTooltip();

        if (this.closesMenu && !isCtrlPressed)
            this._view.closeMenu();

        this.activate(event);
    }

    activate(_event) {
    }

    vfunc_key_focus_in() {
        super.vfunc_key_focus_in();
        this._view.itemFocused(this);
    }
});

/**
 * @param {Shell.App} app - the app to launch
 */
function launchApp(app) {
    Main.overview.hide();

    // Always start something new if the app supports it, switching
    // to existing windows is up to the taskbar
    if (app.state === Shell.AppState.RUNNING && app.can_open_new_window())
        app.open_new_window(-1);
    else
        app.activate();
}

export const AppItem = GObject.registerClass(
class StartMenuAppItem extends Item {
    _init(view, app, displayType) {
        super._init(view, displayType);

        this.app = app;
        this.description = app.get_description();

        this._addIcon(app.create_icon_texture(APP_ICON_SIZE));
        this._addLabel(app.get_name());
        this._enableContextMenu();

        if (view.newApps.includes(app.get_id()))
            this._addNewIndicator();
    }

    _addNewIndicator() {
        this._indicator = new St.Label({
            text: _('New'),
            style_class: 'start-menu-new-indicator',
            y_align: Clutter.ActorAlign.CENTER,
        });

        if (this.displayType === DisplayType.GRID) {
            this._indicator.x_align = Clutter.ActorAlign.CENTER;
            this._box.insert_child_at_index(this._indicator, 0);
        } else {
            this._box.add_child(this._indicator);
        }
    }

    _removeNewIndicator() {
        if (!this._indicator)
            return;

        this._indicator.destroy();
        this._indicator = null;
        this._view.newApps.remove(this.app.get_id());
    }

    _createContextMenu() {
        const menu = new StartAppMenu(this, this._view.pinnedApps);
        menu.setApp(this.app);
        return menu;
    }

    popupMenu(focusFirst) {
        this._removeNewIndicator();
        super.popupMenu(focusFirst);
    }

    vfunc_key_focus_in() {
        super.vfunc_key_focus_in();
        this._removeNewIndicator();
    }

    activate() {
        this._removeNewIndicator();
        launchApp(this.app);
    }
});

export const PinnedAppItem = GObject.registerClass({
    Signals: {'drag-finished': {}},
}, class StartMenuPinnedAppItem extends AppItem {
    _init(view, app) {
        super._init(view, app, DisplayType.GRID);

        this._delegate = this;

        this._draggable = DND.makeDraggable(this, {
            timeoutThreshold: DRAG_TIMEOUT_THRESHOLD,
        });
        this._draggable.connect('drag-begin', () => this._onDragBegin());
        this._draggable.connect('drag-end', () => this._onDragEnd());
    }

    _onDragBegin() {
        this._cancelLongPress();
        this._view.hideTooltip();
        this._contextMenu?.close();

        this.ease({
            scale_x: 0.5,
            scale_y: 0.5,
            opacity: 0,
        });
    }

    _onDragEnd() {
        this.ease({
            scale_x: 1,
            scale_y: 1,
            opacity: 255,
        });
        this.emit('drag-finished');
    }

    getDragActor() {
        return this.app.create_icon_texture(APP_ICON_SIZE);
    }

    getDragActorSource() {
        return this;
    }
});

export const SearchResultItem = GObject.registerClass(
class StartMenuSearchResultItem extends Item {
    _init(view, provider, meta, resultsView, displayType) {
        super._init(view, displayType);

        this._provider = provider;
        this._meta = meta;
        this._resultsView = resultsView;

        const [description] = meta.description?.split('\n') ?? [];
        this.description = description ?? null;

        const icon = meta.createIcon(APP_ICON_SIZE);
        if (icon)
            this._addIcon(icon);
        this._addLabel(meta.name);

        // The description is the interesting part here
        if (provider.id === 'org.gnome.Calculator.desktop' && description) {
            const labels = new St.BoxLayout({
                orientation: Clutter.Orientation.VERTICAL,
                x_expand: true,
            });
            this._box.remove_child(this._label);
            labels.add_child(this._label);
            labels.add_child(new St.Label({
                text: description,
                style_class: 'start-menu-item-description',
            }));
            this._box.add_child(labels);
        }

        if (this._folderPath)
            this._enableContextMenu();
    }

    get _folderPath() {
        if (this._provider.id !== 'org.gnome.Nautilus.desktop')
            return null;

        const path = this.description?.replace(/^~(?=\/|$)/, GLib.get_home_dir());
        return path && GLib.path_is_absolute(path) ? path : null;
    }

    _createContextMenu() {
        return new FileMenu(this, this._folderPath);
    }

    activate() {
        if (this._provider.activateResult) {
            Main.overview.hide();
            this._provider.activateResult(this._meta.id, this._resultsView.terms);

            if (this._meta.clipboardText) {
                St.Clipboard.get_default().set_text(
                    St.ClipboardType.CLIPBOARD, this._meta.clipboardText);
            }
        } else {
            this._view.activateSystemAction(this._meta.id);
        }
    }
});

/**
 * An icon in the row of shortcuts
 */
export const ButtonItem = GObject.registerClass(
class StartMenuButtonItem extends Item {
    _init(view, name, icon, callback) {
        super._init(view, DisplayType.BUTTON, {
            accessible_name: name,
            y_align: Clutter.ActorAlign.CENTER,
        });

        this._callback = callback;

        const params = typeof icon === 'string' ? {icon_name: icon} : {gicon: icon};
        this._addIcon(new St.Icon({icon_size: BUTTON_ICON_SIZE, ...params}));
    }

    activate(event) {
        this._callback(event);
    }
});

export const AppButtonItem = GObject.registerClass(
class StartMenuAppButtonItem extends ButtonItem {
    _init(view, app) {
        super._init(view, app.get_name(), app.get_icon(),
            () => launchApp(app));

        this.app = app;
        this._enableContextMenu();
    }

    _createContextMenu() {
        const menu = new StartAppMenu(this, this._view.pinnedApps);
        menu.setApp(this.app);
        return menu;
    }
});

export const PowerButtonItem = GObject.registerClass(
class StartMenuPowerButtonItem extends ButtonItem {
    _init(view) {
        super._init(view, C_('title', 'Power Off'), 'system-shutdown-symbolic',
            () => this._menu.toggle());

        this.closesMenu = false;

        this._menu = new PowerMenu(this);
        this._menu.connect('activate', () => this._view.closeMenu());
        this.connect('destroy', () => this._menu.destroy());
        view.contextMenuManager.addMenu(this._menu);
    }
});

export const NavigationItem = GObject.registerClass(
class StartMenuNavigationItem extends Item {
    _init(view, text, icon, callback) {
        super._init(view, DisplayType.LIST, {
            y_align: Clutter.ActorAlign.CENTER,
        });
        this.add_style_class_name('navigation');
        this.closesMenu = false;
        this._callback = callback;

        this._addLabel(text);
        const iconActor = new St.Icon({icon_name: icon, icon_size: BUTTON_ICON_SIZE});
        if (icon.startsWith('go-previous'))
            this._box.insert_child_at_index(iconActor, 0);
        else
            this._box.add_child(iconActor);
    }

    get tooltipText() {
        return '';
    }

    activate() {
        this._callback();
    }
});

export const UserItem = GObject.registerClass(
class StartMenuUserItem extends Item {
    _init(view, callback) {
        super._init(view, DisplayType.LIST, {
            // Only as wide as the name, don't expand with the label
            x_expand: false,
            y_align: Clutter.ActorAlign.CENTER,
        });

        this._callback = callback;
        this._user = AccountsService.UserManager.get_default().get_user(
            GLib.get_user_name());

        this._avatar = new Avatar(this._user, {
            styleClass: 'user-icon start-menu-avatar',
            iconSize: AVATAR_SIZE,
        });
        this._addIcon(this._avatar);
        this._addLabel('');

        this._user.connectObject(
            'notify::is-loaded', () => this._sync(),
            'changed', () => this._sync(),
            this);
        this._sync();
    }

    _sync() {
        this._avatar.update();

        const realName = this._user.is_loaded ? this._user.get_real_name() : null;
        const fallback = GLib.get_real_name();
        this._label.text = realName ||
            (fallback !== 'Unknown' ? fallback : GLib.get_user_name());
    }

    activate() {
        this._callback();
    }
});
