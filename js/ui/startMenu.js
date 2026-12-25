// Adapted from ArcMenu, https://gitlab.com/arcmenu/ArcMenu
// Copyright (C) Andrew Zaech and the ArcMenu contributors
// SPDX-License-Identifier: GPL-2.0-or-later

import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GObject from 'gi://GObject';
import St from 'gi://St';

import {BlurBackdrop} from './blurBackdrop.js';
import * as BoxPointer from './boxpointer.js';
import * as Main from './main.js';
import * as PanelMenu from './panelMenu.js';
import * as PopupMenu from './popupMenu.js';
import {ButtonMenu, MenuManager} from './startMenu/menus.js';
import {NewApps, PinnedApps} from './startMenu/pinnedApps.js';
import {StartMenuView} from './startMenu/view.js';

const MENU_HEIGHT = 700;
const BLUR_RADIUS = 80;
const CORNER_RADIUS = 8;

class StartMenu extends PopupMenu.PopupMenu {
    constructor(sourceActor, pinnedApps, newApps) {
        super(sourceActor, 0.5, St.Side.TOP);

        this.actor.add_style_class_name('start-menu');
        Main.uiGroup.add_child(this.actor);
        this.actor.hide();

        this._settings = new Gio.Settings({schema_id: 'org.gnome.shell'});
        this._backdrop = new BlurBackdrop({
            source: global.window_group,
            blurRadius: BLUR_RADIUS,
            cornerRadius: CORNER_RADIUS,
        });
        this._boxPointer.setBackdrop(this._backdrop);

        this.view = new StartMenuView(pinnedApps, newApps);
        this.view.connect('close-requested',
            () => this.close(BoxPointer.PopupAnimation.FULL));
        this.box.add_child(this.view);
    }

    isEmpty() {
        return false;
    }

    _updateHeight() {
        // Don't exceed the screen, the content is scrollable
        const {scaleFactor} = St.ThemeContext.get_for_stage(global.stage);
        const {primaryIndex} = Main.layoutManager;
        const workArea = Main.layoutManager.getWorkAreaForMonitor(primaryIndex);
        const spacing = 2 * this._boxPointer.getArrowHeight() +
            this.box.get_theme_node().get_vertical_padding();
        const maxHeight = Math.floor((workArea.height - spacing) / scaleFactor);

        this.view.style = `height: ${Math.min(MENU_HEIGHT, maxHeight)}px;`;
    }

    _updateBackdrop() {
        // The windows are somewhere else in the overview
        this._backdrop.visible = this._settings.get_boolean('blur-effects') &&
            !Main.overview.visible;
        if (this._backdrop.visible)
            this.actor.add_style_class_name('blurred');
        else
            this.actor.remove_style_class_name('blurred');
    }

    open(animate) {
        if (this.isOpen)
            return;

        this._updateBackdrop();

        this.view.reset();
        this._updateHeight();

        super.open(animate);

        this.view.grab_key_focus();
    }

    close(animate) {
        const wasOpen = this.isOpen;

        super.close(animate);

        if (wasOpen)
            this.view.menuClosed();
    }

    _onKeyPress() {
        // The button already handles activation
        return Clutter.EVENT_PROPAGATE;
    }
}

class StartMenuManager extends MenuManager {
    _onCapturedEvent(actor, event) {
        const view = this.activeMenu?.view;

        if (event.type() === Clutter.EventType.KEY_PRESS &&
            event.get_key_symbol() === Clutter.KEY_Escape &&
            view?.searchActive) {
            view.clearSearch();
            return Clutter.EVENT_STOP;
        }

        return super._onCapturedEvent(actor, event);
    }
}

export const StartMenuButton = GObject.registerClass(
class StartMenuButton extends PanelMenu.Button {
    constructor() {
        super(0.5, _('Start'), true);

        // The menus are not part of the panel's menu manager
        // to not open them by moving the pointer over the panel
        this.menu.destroy();
        this.menu = null;

        this.name = 'panelStartMenu';
        this.add_style_class_name('start-menu-button');
        this.add_child(new St.Icon({
            style_class: 'start-menu-button-icon',
            icon_name: 'start-menu',
            y_align: Clutter.ActorAlign.CENTER,
        }));

        this._pinnedApps = new PinnedApps();
        this._newApps = new NewApps();

        this._startMenu = new StartMenu(this, this._pinnedApps, this._newApps);
        this._buttonMenu = new ButtonMenu(this);

        this._menuManager = new StartMenuManager(this);
        for (const menu of [this._startMenu, this._buttonMenu]) {
            this._menuManager.addMenu(menu);
            menu.connect('open-state-changed', () => this._onOpenStateChanged());
        }

        this.connect('popup-menu', () => this._toggle(this._buttonMenu));
    }

    vfunc_event(event) {
        const type = event.type();
        if (type === Clutter.EventType.BUTTON_PRESS &&
            event.get_button() === Clutter.BUTTON_SECONDARY) {
            this._toggle(this._buttonMenu);
            return Clutter.EVENT_STOP;
        } else if (type === Clutter.EventType.BUTTON_PRESS ||
            type === Clutter.EventType.TOUCH_BEGIN) {
            this.toggleMenu();
            return Clutter.EVENT_STOP;
        }

        return Clutter.EVENT_PROPAGATE;
    }

    vfunc_key_press_event(event) {
        const symbol = event.get_key_symbol();
        if (symbol === Clutter.KEY_Return || symbol === Clutter.KEY_space) {
            this.toggleMenu();
            return Clutter.EVENT_STOP;
        }

        return super.vfunc_key_press_event(event);
    }

    /**
     * Open or close the start menu
     */
    toggleMenu() {
        this._toggle(this._startMenu);
    }

    _toggle(menu) {
        if (menu.isOpen) {
            menu.close(BoxPointer.PopupAnimation.FULL);
            return;
        }

        Main.panel.menuManager.activeMenu?.close();

        // The panel is hidden while there is a fullscreen window
        const {panelBox} = Main.layoutManager;
        if (!panelBox.visible) {
            panelBox.show();
            this._panelForced = true;
        }

        this._updateArrowSide(menu);
        menu.open(BoxPointer.PopupAnimation.FULL);
    }

    _updateArrowSide(menu) {
        const monitor = Main.layoutManager.primaryMonitor;
        const {origin, size} = Main.panel.get_transformed_extents();
        const panelOnTop = origin.y + size.height / 2 < monitor.y + monitor.height / 2;

        menu.actor.updateArrowSide(panelOnTop ? St.Side.TOP : St.Side.BOTTOM);
    }

    _onOpenStateChanged() {
        if (this._startMenu.isOpen || this._buttonMenu.isOpen) {
            this.add_style_pseudo_class('active');
            return;
        }

        this.remove_style_pseudo_class('active');

        if (this._panelForced) {
            this._panelForced = false;
            Main.layoutManager.panelBox.visible =
                !(global.window_group.visible && Main.layoutManager.primaryMonitor?.inFullscreen);
        }
    }

    vfunc_hide() {
        this._startMenu?.close();
        this._buttonMenu?.close();
        super.vfunc_hide();
    }

    _onDestroy() {
        this._startMenu.destroy();
        this._buttonMenu.destroy();
        this._pinnedApps.destroy();
        this._newApps.destroy();
        super._onDestroy();
    }
});
