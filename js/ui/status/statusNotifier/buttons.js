// Adapted from the AppIndicator and KStatusNotifierItem Support extension
// (https://github.com/ubuntu/gnome-shell-extension-appindicator)
// SPDX-License-Identifier: GPL-2.0-or-later

import Clutter from 'gi://Clutter';
import GLib from 'gi://GLib';
import GObject from 'gi://GObject';
import St from 'gi://St';

import * as Main from '../../main.js';
import {DBusMenuClient} from './dbusMenu.js';
import {StatusNotifierIcon} from './icon.js';
import {Status} from './item.js';

const LEGACY_ICON_SIZE = 16;
const TOOLTIP_DELAY = 300; // ms
const TOOLTIP_GAP = 6; // pixels

/**
 * @param {string} markup - text with the HTML subset allowed in tooltips
 * @returns {string}
 */
function stripMarkup(markup) {
    return markup
        .replace(/<br\s*\/?>/gi, '\n')
        .replace(/<[^>]*>/g, '')
        .replace(/&lt;/g, '<')
        .replace(/&gt;/g, '>')
        .replace(/&quot;/g, '"')
        .replace(/&(apos|#39);/g, "'")
        .replace(/&nbsp;/g, ' ')
        .replace(/&amp;/g, '&')
        .trim();
}

// An icon in the popup of the tray
const TrayButton = GObject.registerClass({
    Signals: {
        // Whether the icon should be shown has changed
        'shown-changed': {},
    },
}, class TrayButton extends St.Widget {
    constructor(tray) {
        super({
            style_class: 'tray-item-button',
            layout_manager: new Clutter.BinLayout(),
            reactive: true,
            can_focus: true,
            track_hover: true,
        });

        this._tray = tray;
        this._toolTip = null;
        this._toolTipId = 0;

        this._box = new St.BoxLayout({
            style_class: 'tray-item-box',
            x_align: Clutter.ActorAlign.CENTER,
            y_align: Clutter.ActorAlign.CENTER,
        });
        this.add_child(this._box);

        this.connect('notify::hover', () => this._syncToolTip());
        this.connect('notify::mapped', () => this._syncToolTip());
        this.connect('destroy', () => this._onDestroy());
    }

    get shown() {
        return true;
    }

    _getToolTipText() {
        return '';
    }

    _syncToolTip() {
        if (!this.hover || !this.mapped) {
            this._hideToolTip();
            return;
        }

        if (this._toolTip || this._toolTipId)
            return;

        this._toolTipId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, TOOLTIP_DELAY, () => {
            this._toolTipId = 0;
            this._showToolTip();
            return GLib.SOURCE_REMOVE;
        });
        GLib.Source.set_name_by_id(this._toolTipId, '[gnome-shell] TrayButton tooltip');
    }

    _showToolTip() {
        const text = this._getToolTipText();
        if (!text)
            return;

        this._toolTip = new St.Label({style_class: 'tray-tooltip', text});
        Main.uiGroup.add_child(this._toolTip);

        // Outside of the popup, to not cover other icons
        const extents = this.get_transformed_extents();
        const popupExtents = this._tray.menu.box.get_transformed_extents();
        const monitor = Main.layoutManager.findMonitorForActor(this);
        const [, , width, height] = this._toolTip.get_preferred_size();

        const x = extents.get_x() + (extents.get_width() - width) / 2;
        let y = popupExtents.get_y() - height - TOOLTIP_GAP;
        if (y < monitor.y)
            y = popupExtents.get_y() + popupExtents.get_height() + TOOLTIP_GAP;
        this._toolTip.set_position(
            Math.round(Math.clamp(x, monitor.x, Math.max(monitor.x, monitor.x + monitor.width - width))),
            Math.round(y));
    }

    _hideToolTip() {
        if (this._toolTipId)
            GLib.source_remove(this._toolTipId);
        this._toolTipId = 0;
        this._toolTip?.destroy();
        this._toolTip = null;
    }

    _onDestroy() {
        this._hideToolTip();
    }
});

export const StatusNotifierButton = GObject.registerClass(
class StatusNotifierButton extends TrayButton {
    constructor(item, tray) {
        super(tray);

        this._item = item;
        this._menuClient = null;
        this._menuPath = null;
        this._doubleClickId = 0;
        this._scrollDelta = [0, 0];

        this._box.add_child(new StatusNotifierIcon(item));

        this._label = new St.Label({
            style_class: 'tray-item-label',
            y_align: Clutter.ActorAlign.CENTER,
        });
        this._box.add_child(this._label);

        this.connect('popup-menu',
            () => this._openMenu(Clutter.get_current_event_time()));

        item.connectObject(
            'ready', () => this._sync(),
            'status-changed', () => this._sync(),
            'menu-changed', () => this._syncMenu(),
            'label-changed', () => this._syncLabel(),
            'title-changed', () => this._syncTitle(),
            'destroy', () => this.destroy(), this);
        this._sync();
    }

    get shown() {
        return this._item.ready && this._item.status !== Status.PASSIVE;
    }

    _sync() {
        this._syncLabel();
        this._syncTitle();
        this._syncMenu();
        this.emit('shown-changed');
    }

    _syncLabel() {
        const {label} = this._item;
        this._label.text = label;
        this._label.visible = label !== '';
    }

    _syncTitle() {
        this.accessible_name = this._item.accessibleName;
        if (this._toolTip)
            this._toolTip.text = this._getToolTipText();
    }

    _syncMenu() {
        const menuPath = this.shown ? this._item.menuPath : null;
        if (menuPath === this._menuPath)
            return;

        this._menuPath = menuPath;
        this._menuClient?.destroy();
        this._menuClient = null;

        if (menuPath) {
            this._menuClient = new DBusMenuClient(this._item, this._tray);
            Main.panel.menuManager.addMenu(this._menuClient.menu);
        }
    }

    _getToolTipText() {
        const {title, text} = this._item.toolTip;
        return [title || this._item.title || this._item.accessibleName, text]
            .map(stripMarkup).filter(s => s).join('\n');
    }

    vfunc_button_press_event(event) {
        this._onClicked(event, event.get_button());
        return Clutter.EVENT_STOP;
    }

    vfunc_touch_event(event) {
        if (event.type() !== Clutter.EventType.TOUCH_BEGIN)
            return Clutter.EVENT_PROPAGATE;

        this._onClicked(event, Clutter.BUTTON_PRIMARY);
        return Clutter.EVENT_STOP;
    }

    vfunc_key_press_event(event) {
        const symbol = event.get_key_symbol();
        if ([Clutter.KEY_space, Clutter.KEY_Return, Clutter.KEY_KP_Enter].includes(symbol)) {
            this._openMenu(event.get_time());
            return Clutter.EVENT_STOP;
        }

        return super.vfunc_key_press_event(event);
    }

    _onClicked(event, button) {
        const [x, y] = event.get_coords();
        const time = event.get_time();
        const doubleClick = this._cancelDoubleClick();

        this._hideToolTip();

        switch (button) {
        case Clutter.BUTTON_MIDDLE:
            this._item.secondaryActivate(x, y, time).catch(logError);
            this._tray.menu.close();
            break;
        case Clutter.BUTTON_SECONDARY:
            this._openMenu(time);
            break;
        default:
            if (doubleClick || !this._menuClient) {
                this._item.activate(x, y, time).catch(logError);
                this._tray.menu.close();
            } else if (this._item.supportsActivation === false || this._item.isMenu) {
                this._openMenu(time);
            } else {
                this._waitForDoubleClick(time);
            }
        }
    }

    // The item is activated by a double click and shows the menu otherwise
    _waitForDoubleClick(time) {
        const {doubleClickTime} = global.stage.context.get_settings();
        this._doubleClickId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, doubleClickTime, () => {
            this._doubleClickId = 0;
            if (this.mapped)
                this._openMenu(time);
            return GLib.SOURCE_REMOVE;
        });
        GLib.Source.set_name_by_id(this._doubleClickId, '[gnome-shell] StatusNotifierButton double click');
    }

    _cancelDoubleClick() {
        if (!this._doubleClickId)
            return false;
        GLib.source_remove(this._doubleClickId);
        this._doubleClickId = 0;
        return true;
    }

    _openMenu(time) {
        if (this._menuClient) {
            this._menuClient.toggle();
            return;
        }

        const extents = this.get_transformed_extents();
        this._item.contextMenu(
            Math.round(extents.get_x()), Math.round(extents.get_y()), time).catch(logError);
        this._tray.menu.close();
    }

    vfunc_scroll_event(event) {
        if (event.get_scroll_direction() !== Clutter.ScrollDirection.SMOOTH)
            return Clutter.EVENT_PROPAGATE;

        // Touchpads scroll by fractions of a step
        ['horizontal', 'vertical'].forEach((orientation, i) => {
            this._scrollDelta[i] += event.get_scroll_delta()[i];
            const steps = Math.trunc(this._scrollDelta[i]);
            if (steps === 0)
                return;
            this._scrollDelta[i] -= steps;
            this._item.scroll(steps, orientation).catch(logError);
        });
        return Clutter.EVENT_STOP;
    }

    _onDestroy() {
        this._cancelDoubleClick();
        this._menuClient?.destroy();
        this._menuClient = null;
        super._onDestroy();
    }
});

// An icon that uses the old X11 protocol
export const LegacyTrayButton = GObject.registerClass(
class LegacyTrayButton extends TrayButton {
    constructor(icon, tray) {
        super(tray);

        this._icon = icon;
        this.accessible_name = this._getToolTipText();

        this._box.add_child(icon);
        St.ThemeContext.get_for_stage(global.stage).connectObject(
            'notify::scale-factor', () => this._updateSize(), this);
        this._updateSize();
    }

    get icon() {
        return this._icon;
    }

    _getToolTipText() {
        return this._icon.title || this._icon.wm_class || '';
    }

    _updateSize() {
        const {scaleFactor} = St.ThemeContext.get_for_stage(global.stage);
        const size = LEGACY_ICON_SIZE * scaleFactor;
        this._icon.set_size(size, size);
    }

    _click(event) {
        this._hideToolTip();
        this._icon.click(event);
        // The windows of the application don't get events while it is open
        this._tray.menu.close();
        return Clutter.EVENT_STOP;
    }

    vfunc_button_release_event(event) {
        return this._click(event);
    }

    vfunc_key_release_event(event) {
        const symbol = event.get_key_symbol();
        if ([Clutter.KEY_space, Clutter.KEY_Return, Clutter.KEY_KP_Enter].includes(symbol))
            return this._click(event);
        return super.vfunc_key_release_event(event);
    }

    _onDestroy() {
        // Owned by the tray manager
        this._box.remove_child(this._icon);
        super._onDestroy();
    }
});
