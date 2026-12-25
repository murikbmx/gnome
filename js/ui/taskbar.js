// The taskbar: pinned and running apps in the panel.
//
// Based on taskbar.js, appIcons.js, notificationsMonitor.js and utils.js of
// the Dash to Panel extension (https://github.com/home-sweet-gnome/dash-to-panel),
// which in turn is based on code from the Dash to Dock extension by micheleg
// and the Taskbar extension by Zorin OS.
//
// SPDX-License-Identifier: GPL-2.0-or-later

import Atk from 'gi://Atk';
import Clutter from 'gi://Clutter';
import GdkPixbuf from 'gi://GdkPixbuf';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import GObject from 'gi://GObject';
import Mtk from 'gi://Mtk';
import Shell from 'gi://Shell';
import St from 'gi://St';

import * as AppDisplay from './appDisplay.js';
import * as AppFavorites from './appFavorites.js';
import * as AppMenu from './appMenu.js';
import * as BoxPointer from './boxpointer.js';
import * as Dash from './dash.js';
import * as DND from './dnd.js';
import * as Main from './main.js';
import * as MessageTray from './messageTray.js';
import * as PanelMenu from './panelMenu.js';
import * as Signals from '../misc/signals.js';

Gio._promisify(St.IconInfo.prototype, 'load_icon_async');
Gio._promisify(GdkPixbuf.Pixbuf, 'new_from_stream_async', 'new_from_stream_finish');

const ICON_SIZE = 29;
const ANIMATION_TIME = 200;

const HOVER_ANIMATION_TIME = 160;
const HOVER_TRAVEL = 0.3; // in icon heights
const HOVER_SCROLL_DELAY = 100;

const DOUBLE_CLICK_TIME = 450;
const CYCLE_MEMORY_TIME = 3000;

const INDICATOR_SIZE = 3;
// The part of the width of the button that the indicator takes
const INDICATOR_WIDTH_FACTOR = 0.255;
const MAX_INDICATORS = 4;

const DANCE_PERIOD = 3000;
const DANCE_ANGLE = 15;

const MAX_BADGE_COUNT = 9;

// Vertical space the hidden dash leaves below the workspaces in the overview
const OVERVIEW_BOTTOM_SPACE = 60;

const DOMINANT_COLOR_ICON_SIZE = 64;
const FALLBACK_COLOR = [0.9, 0.9, 0.9];

/**
 * @param {Shell.App} app
 * @returns {Meta.Window[]} windows of the app that belong in the taskbar,
 *   most recently used first
 */
function getTaskbarWindows(app) {
    return app.get_windows().filter(w => !w.skip_taskbar);
}

function getWindowPosition(window) {
    return window._taskbarPosition ?? window.get_stable_sequence();
}

function compareWindows(a, b) {
    return getWindowPosition(a) - getWindowPosition(b);
}

/**
 * Remembers which windows of an app a series of clicks goes through, as the
 * order of the app's windows changes with every activation.
 */
class WindowCycler {
    constructor() {
        this._timeoutId = 0;
        this._reset();
    }

    _reset() {
        if (this._timeoutId)
            GLib.source_remove(this._timeoutId);
        this._timeoutId = 0;

        this._app = null;
        this._entries = [];
        this._index = 0;
    }

    // Whether the last click on the app minimized its windows
    isMinimized(app) {
        return this._app === app &&
            this._entries[this._index % this._entries.length] === null;
    }

    next(app) {
        // The null entry stands for "minimize all windows"
        const entries = [...getTaskbarWindows(app), null];

        if (this._app !== app || this._entries.length !== entries.length) {
            this._app = app;
            this._entries = entries;
            this._index = 0;
        }

        if (this._timeoutId)
            GLib.source_remove(this._timeoutId);
        this._timeoutId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, CYCLE_MEMORY_TIME, () => {
            this._timeoutId = 0;
            this._reset();
            return GLib.SOURCE_REMOVE;
        });
        GLib.Source.set_name_by_id(this._timeoutId, '[gnome-shell] WindowCycler');

        this._index++;
        const window = this._entries[this._index % this._entries.length];
        if (window)
            Main.activateWindow(window);
        else
            minimizeWindows(app, true);
    }

    destroy() {
        this._reset();
    }
}

function minimizeWindows(app, all) {
    const workspace = global.workspace_manager.get_active_workspace();
    const windows = getTaskbarWindows(app).filter(
        w => w.get_workspace() === workspace && w.showing_on_its_workspace());

    // The first window is the most recently used one
    (all ? windows : windows.slice(0, 1)).forEach(w => w.minimize());
}

/**
 * Finds the color that stands for an app, using the algorithm of the Unity
 * launcher:
 * https://bazaar.launchpad.net/~unity-team/unity/trunk/view/head:/launcher/LauncherIcon.cpp
 */
class DominantColors extends Signals.EventEmitter {
    constructor() {
        super();

        this._colors = new Map();
        this._iconTheme = new St.IconTheme();
        this._cancellable = new Gio.Cancellable();

        St.TextureCache.get_default().connectObject('icon-theme-changed', () => {
            this._cancellable.cancel();
            this._cancellable = new Gio.Cancellable();
            this._colors.clear();
            this.emit('changed');
        }, this);
    }

    destroy() {
        this._cancellable.cancel();
        St.TextureCache.get_default().disconnectObject(this);
    }

    // Returns the color of the app as an array of components between 0 and 1.
    // The first call for an app starts loading its icon, 'changed' is emitted
    // when the color is available.
    lookup(app) {
        const id = app.get_id();
        if (!this._colors.has(id)) {
            this._colors.set(id, FALLBACK_COLOR);
            this._load(app, id, this._cancellable).catch(e => {
                if (!e.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED))
                    console.warn(`Failed to get the color of ${id}: ${e.message}`);
            });
        }
        return this._colors.get(id);
    }

    async _load(app, id, cancellable) {
        const pixbuf = await this._loadPixbuf(app.get_icon(), cancellable);
        if (!pixbuf || cancellable.is_cancelled())
            return;

        this._colors.set(id, this._computeColor(pixbuf));
        this.emit('changed');
    }

    async _loadPixbuf(gicon, cancellable) {
        if (gicon instanceof Gio.FileIcon) {
            const stream = await gicon.load_async(DOMINANT_COLOR_ICON_SIZE, cancellable);
            return GdkPixbuf.Pixbuf.new_from_stream_async(
                Array.isArray(stream) ? stream[0] : stream, cancellable);
        }

        if (!gicon)
            return null;

        const info = this._iconTheme.lookup_by_gicon(gicon,
            DOMINANT_COLOR_ICON_SIZE, 0);
        return info?.load_icon_async(cancellable) ?? null;
    }

    _computeColor(pixbuf) {
        const pixels = pixbuf.get_pixels();
        const {width, height, nChannels, rowstride, hasAlpha} = pixbuf;
        const stepX = Math.max(1, Math.floor(width / DOMINANT_COLOR_ICON_SIZE));
        const stepY = Math.max(1, Math.floor(height / DOMINANT_COLOR_ICON_SIZE));

        let total = 0, rTotal = 0, gTotal = 0, bTotal = 0;
        for (let y = 0; y < height; y += stepY) {
            for (let x = 0; x < width; x += stepX) {
                const offset = y * rowstride + x * nChannels;
                const r = pixels[offset];
                const g = pixels[offset + 1];
                const b = pixels[offset + 2];
                const a = hasAlpha ? pixels[offset + 3] : 255;

                const saturation = Math.max(r, g, b) - Math.min(r, g, b);
                const relevance = 0.1 * 255 * 255 + 0.9 * a * saturation;

                rTotal += r * relevance;
                gTotal += g * relevance;
                bTotal += b * relevance;
                total += relevance;
            }
        }

        if (total === 0)
            return FALLBACK_COLOR;

        return this._normalizeColor(
            rTotal / total / 255, gTotal / total / 255, bTotal / total / 255);
    }

    // Keep the hue, but use a fixed brightness and saturation
    _normalizeColor(r, g, b) {
        const max = Math.max(r, g, b);
        const chroma = max - Math.min(r, g, b);
        const value = 0.9;
        let saturation = max > 0 ? chroma / max : 0;
        if (saturation > 0.15)
            saturation = 0.65;

        if (chroma === 0)
            return [value, value, value];

        // Scale every component's distance from the brightest one
        return [r, g, b].map(c => {
            const component = value * (1 - saturation * (max - c) / chroma);
            return Math.round(component * 255) / 255;
        });
    }
}

/**
 * Tracks the number of notifications of each app, both from the message tray
 * and from apps that support the launcher API of Unity:
 * https://wiki.ubuntu.com/Unity/LauncherAPI
 */
class NotificationsMonitor extends Signals.EventEmitter {
    constructor() {
        super();

        this._states = new Map();
        this._tracker = Shell.WindowTracker.get_default();

        this._launcherEntryId = Gio.DBus.session.signal_subscribe(
            null, 'com.canonical.Unity.LauncherEntry', 'Update', null, null,
            Gio.DBusSignalFlags.NONE,
            (connection, sender, path, iface, signal, params) =>
                this._onLauncherUpdate(params));
        // Apps check for this name before they send updates
        this._nameId = Gio.DBus.session.own_name('com.canonical.Unity',
            Gio.BusNameOwnerFlags.ALLOW_REPLACEMENT, null, null);

        this._tracker.connectObject('notify::focus-app', () => {
            const id = this._tracker.focus_app?.get_id();
            if (this._states.has(id))
                this._update(id, {count: 0, urgent: false, trayCount: 0, trayUrgent: false});
        }, this);

        Main.messageTray.connectObject(
            'source-added', (tray, source) => this._addSource(source),
            'source-removed', (tray, source) => source.disconnectObject(this),
            this);
        Main.messageTray.getSources().forEach(s => this._addSource(s));
    }

    destroy() {
        Gio.DBus.session.signal_unsubscribe(this._launcherEntryId);
        Gio.DBus.session.unown_name(this._nameId);
        this._tracker.disconnectObject(this);
        Main.messageTray.getSources().forEach(s => s.disconnectObject(this));
        Main.messageTray.disconnectObject(this);
    }

    // Returns the number of notifications and whether they are urgent
    getState(app) {
        const state = this._states.get(app.get_id());
        if (!state)
            return {total: 0, urgent: false};

        return {
            total: (state.countVisible && state.count) || state.trayCount,
            urgent: state.urgent || (state.trayUrgent && state.trayCount > 0),
        };
    }

    _update(id, changes) {
        const state = this._states.get(id) ?? {
            count: 0,
            countVisible: false,
            urgent: false,
            trayCount: 0,
            trayUrgent: false,
        };
        Object.assign(state, changes);

        if (this._tracker.focus_app?.get_id() === id)
            state.count = state.trayCount = 0;

        this._states.set(id, state);
        this.emit('changed', id);
    }

    _onLauncherUpdate(params) {
        if (!params.is_of_type(new GLib.VariantType('(sa{sv})')))
            return;

        const [uri, props] = params.deepUnpack();
        const id = uri.replace(/^application:\/\//, '');
        const changes = {};

        const count = props['count']?.deepUnpack();
        if (count !== undefined)
            changes.count = Number(count) || 0;
        const countVisible = props['count-visible']?.deepUnpack();
        if (countVisible !== undefined)
            changes.countVisible = !!countVisible;
        const urgent = props['urgent']?.deepUnpack();
        if (urgent !== undefined)
            changes.urgent = !!urgent;

        this._update(id, changes);
    }

    _getSourceAppId(source) {
        let id = source._appId ?? source.app?.get_id?.();
        if (!id && source.policy instanceof MessageTray.NotificationApplicationPolicy)
            id = source.policy.id;
        if (!id)
            return null;

        return id.endsWith('.desktop') ? id : `${id}.desktop`;
    }

    _addSource(source) {
        const id = this._getSourceAppId(source);
        if (!id)
            return;

        // Only windows that demand attention have a source that is tied to them
        const isAttentionSource = source.constructor.name === 'WindowAttentionSource';
        const update = () => {
            this._update(id, {
                trayCount: source.count,
                trayUrgent: source.count > 0 && (isAttentionSource ||
                    source.notifications.some(n => n.urgency > MessageTray.Urgency.NORMAL)),
            });
        };

        source.connectObject('notify::count', update, this);
        update();
    }
}

class TaskbarAppMenu extends AppMenu.AppMenu {
    constructor(sourceActor) {
        super(sourceActor, St.Side.BOTTOM, {
            favoritesSection: true,
            showSingleWindows: true,
        });
        this.enableBlur();

        // Only close the windows that are represented in the taskbar
        this._quitItem.destroy();
        this._quitItem = this.addAction('', () => {
            const time = global.get_current_time();
            getTaskbarWindows(this._app).forEach(w => w.delete(time));
        });
        this._updateQuitItem();
    }

    _updateQuitItem() {
        const count = this._app ? getTaskbarWindows(this._app).length : 0;
        this._quitItem.visible = count > 0;
        if (count > 0) {
            this._quitItem.label.text =
                ngettext('Quit %d Window', 'Quit %d Windows', count).format(count);
        }
    }

    _updateWindowsSection() {
        super._updateWindowsSection();
        this._updateQuitItem();
    }

    _updateDetailsVisibility() {
        this._detailsItem.hide();
    }
}

const TaskbarAppIcon = GObject.registerClass(
class TaskbarAppIcon extends AppDisplay.AppIcon {
    _init(app, taskbar) {
        this._taskbar = taskbar;
        this._nWindows = 0;
        this._lastClickTime = 0;
        this._updateGeometryId = 0;

        super._init(app, {
            setSizeManually: true,
            showLabel: false,
            expandTitleOnHover: false,
        });

        this.style_class = 'taskbar-app-icon';
        this.accessible_name = app.get_name();
        this.y_expand = true;

        // The icon is moved by the hover animation, the rest is not
        this.set_child(null);
        this._iconContainer.add_style_class_name('taskbar-icon-padding');
        this.iconArea = new St.Widget({
            style_class: 'taskbar-icon-area',
            layout_manager: new Clutter.BinLayout(),
        });
        this.iconArea.add_child(this._iconContainer);

        this._badge = new St.Label({
            style_class: 'taskbar-badge',
            x_expand: true,
            y_expand: true,
            x_align: Clutter.ActorAlign.START,
            y_align: Clutter.ActorAlign.START,
            visible: false,
        });
        this.iconArea.add_child(this._badge);

        this._container = new St.Widget({
            style_class: 'taskbar-app-container',
            layout_manager: new Clutter.BinLayout(),
        });
        this._container.add_child(this.iconArea);

        // Two indicators, so that they can replace each other smoothly when
        // the focus changes
        this._focusedIndicator = this._createIndicator(true);
        this._unfocusedIndicator = this._createIndicator(false);
        this.set_child(this._container);

        this.icon._iconBin.set_pivot_point(0.5, 0.5);
        this.icon.setIconSize(ICON_SIZE);

        this.app.connectObject('windows-changed',
            () => this._onWindowsChanged(), this);
        global.display.connectObject('notify::focus-window',
            () => this._updateIndicators(), this);
        this._taskbar.colors.connectObject('changed', () => {
            this._focusedIndicator.queue_repaint();
            this._unfocusedIndicator.queue_repaint();
        }, this);
        this._taskbar.notifications.connectObject('changed', (monitor, id) => {
            if (id === this.app.get_id())
                this._updateNotifications();
        }, this);
        this.connect('notify::mapped', () => {
            if (this.mapped)
                this._updateIndicators();
        });

        this._onWindowsChanged();
    }

    _onDestroy() {
        this._taskbar.setDancing(this.icon._iconBin, false);
        if (this._updateGeometryId)
            GLib.source_remove(this._updateGeometryId);
        this._updateGeometryId = 0;
        this._menu?.destroy();
        this._menu = null;

        super._onDestroy();
    }

    // Load the icon at twice its size and scale it down
    _createIcon(iconSize) {
        const {scaleFactor} = St.ThemeContext.get_for_stage(global.stage);
        const icon = this.app.create_icon_texture(2 * iconSize);
        icon.set_size(iconSize * scaleFactor, iconSize * scaleFactor);
        return icon;
    }

    // The dot of the app grid is replaced with our own indicators
    _updateRunningStyle() {
        this._dot.hide();
    }

    // The drag starts and ends in place
    scaleAndFade() {
    }

    undoScaleAndFade() {
    }

    getDragActor() {
        return this.app.create_icon_texture(ICON_SIZE);
    }

    handleDragOver(source) {
        if (source === Main.xdndHandler && this._nWindows > 0) {
            if (this._nWindows === 1)
                Main.activateWindow(getTaskbarWindows(this.app)[0]);
            else
                Main.overview.show();
            return DND.DragMotionResult.MOVE_DROP;
        }

        return DND.DragMotionResult.CONTINUE;
    }

    acceptDrop() {
        return false;
    }

    popupMenu() {
        this.setForcedHighlight(true);
        this._removeMenuTimeout();
        this.fake_release();

        if (!this._menu) {
            this._menu = new TaskbarAppMenu(this);
            this._menu.setApp(this.app);
            this._menu.connect('open-state-changed', (menu, isPoppedUp) => {
                if (!isPoppedUp)
                    this._onMenuPoppedDown();
            });
            Main.overview.connectObject('hiding',
                () => this._menu.close(), this);

            Main.uiGroup.add_child(this._menu.actor);
            this._menuManager.addMenu(this._menu);
        }

        this.emit('menu-state-changed', true);
        this._menu.open(BoxPointer.PopupAnimation.FULL);

        return false;
    }

    _onMenuPoppedDown() {
        super._onMenuPoppedDown();
        this.sync_hover();
    }

    vfunc_scroll_event(event) {
        const windows = getTaskbarWindows(this.app).sort(compareWindows);
        if (windows.length === 0)
            return Clutter.EVENT_PROPAGATE;

        let offset;
        switch (event.get_scroll_direction()) {
        case Clutter.ScrollDirection.UP:
        case Clutter.ScrollDirection.LEFT:
            offset = -1;
            break;
        case Clutter.ScrollDirection.DOWN:
        case Clutter.ScrollDirection.RIGHT:
            offset = 1;
            break;
        default:
            return Clutter.EVENT_PROPAGATE;
        }

        const index = windows.indexOf(global.display.focus_window);
        const nextIndex = index < 0
            ? 0 : (index + offset + windows.length) % windows.length;
        if (nextIndex !== index)
            Main.activateWindow(windows[nextIndex]);

        return Clutter.EVENT_PROPAGATE;
    }

    activate(button) {
        const event = Clutter.get_current_event();
        const modifiers = event?.get_state() ?? 0;
        const ctrlPressed = !!(modifiers & Clutter.ModifierType.CONTROL_MASK);
        const shiftPressed = !!(modifiers & Clutter.ModifierType.SHIFT_MASK);

        const time = global.get_current_time();
        const isDoubleClick = time - this._lastClickTime < DOUBLE_CLICK_TIME;
        this._lastClickTime = time;

        if (this._nWindows === 0 || ctrlPressed || button === Clutter.BUTTON_MIDDLE)
            this._launch();
        else if (shiftPressed)
            minimizeWindows(this.app, isDoubleClick);
        else if (Main.overview.visible)
            this.app.activate();
        else if (this._isFocused() || this._taskbar.cycler.isMinimized(this.app))
            this._taskbar.cycler.next(this.app);
        else
            Main.activateWindow(getTaskbarWindows(this.app)[0]);

        Main.overview.hide();
    }

    _launch() {
        const windows = this.app.get_windows();

        if (this.app.state === Shell.AppState.RUNNING && this.app.can_open_new_window()) {
            this.animateLaunch();
            this.app.open_new_window(-1);
        } else if (windows.length > 0) {
            Main.activateWindow(windows[0]);
        } else {
            this.animateLaunch();
            this.app.activate();
        }
    }

    _isFocused() {
        return !!global.display.focus_window &&
            Shell.WindowTracker.get_default().focus_app === this.app;
    }

    _onWindowsChanged() {
        this._nWindows = getTaskbarWindows(this.app).length;

        this._focusedIndicator.queue_repaint();
        this._unfocusedIndicator.queue_repaint();
        this._updateIndicators();
        this._updateNotifications();
        this.queueUpdateGeometry();
    }

    // Tell the window manager where windows are minimized to
    queueUpdateGeometry() {
        if (this._updateGeometryId)
            return;

        this._updateGeometryId = GLib.idle_add(GLib.PRIORITY_LOW, () => {
            this._updateGeometryId = 0;
            if (!this.mapped)
                return GLib.SOURCE_REMOVE;

            const [x, y] = this.get_transformed_position();
            const [width, height] = this.get_transformed_size();
            const rect = new Mtk.Rectangle({
                x: Math.round(x),
                y: Math.round(y),
                width: Math.round(width),
                height: Math.round(height),
            });
            getTaskbarWindows(this.app).forEach(w => w.set_icon_geometry(rect));
            return GLib.SOURCE_REMOVE;
        });
        GLib.Source.set_name_by_id(this._updateGeometryId, '[gnome-shell] TaskbarAppIcon geometry');
    }

    _createIndicator(focused) {
        const indicator = new St.DrawingArea({
            y_expand: true,
            width: 0,
        });
        indicator.connect('repaint', () => this._drawIndicator(indicator, focused));
        this._container.add_child(indicator);
        return indicator;
    }

    _updateIndicators() {
        // The size depends on the style
        if (!this.get_stage())
            return;

        const [, buttonWidth] = this.iconArea.get_preferred_width(-1);
        const width = Math.round(buttonWidth * INDICATOR_WIDTH_FACTOR);
        const running = this._nWindows > 0;
        const focused = running && this._isFocused();

        this._setIndicatorWidth(this._focusedIndicator, focused ? width : 0);
        this._setIndicatorWidth(this._unfocusedIndicator, running && !focused ? width : 0);
    }

    _setIndicatorWidth(indicator, width) {
        if (!this.mapped) {
            indicator.remove_all_transitions();
            indicator.width = width;
            return;
        }

        indicator.ease({
            width,
            duration: ANIMATION_TIME,
            mode: Clutter.AnimationMode.EASE_IN_OUT_CUBIC,
        });
    }

    _drawIndicator(area, focused) {
        const [width, height] = area.get_surface_size();
        const cr = area.get_context();
        const n = Math.min(this._nWindows, MAX_INDICATORS);

        if (n > 0 && width > 0) {
            const {scaleFactor} = St.ThemeContext.get_for_stage(global.stage);
            const size = INDICATOR_SIZE * scaleFactor;
            const color = this._taskbar.colors.lookup(this.app);
            const drawPart = (x, partWidth, factor) => {
                cr.setSourceRGBA(...color.map(c => c * factor), 1);
                cr.rectangle(x, height - size, partWidth, size);
                cr.fill();
            };

            if (n === 1) {
                drawPart(0, width, 1);
            } else {
                // A darker part at the end stands for the other windows
                const darkWidth = Math.max(width * (focused ? 2 : 10) / 48, 2 * scaleFactor);
                const separatorWidth = scaleFactor;
                const lightWidth = width - darkWidth - separatorWidth;
                drawPart(0, lightWidth, 1);
                drawPart(lightWidth, separatorWidth, 0.3);
                drawPart(width - darkWidth, darkWidth, 0.7);
            }
        }

        cr.$dispose();
    }

    _updateNotifications() {
        const {total, urgent} = this._nWindows > 0
            ? this._taskbar.notifications.getState(this.app)
            : {total: 0, urgent: false};

        this._taskbar.setDancing(this.icon._iconBin, urgent);
        this._badge.visible = total > 0;
        this._badge.text = total > MAX_BADGE_COUNT ? `${MAX_BADGE_COUNT}+` : `${total}`;
    }

    setPinnedHighlight(highlight) {
        if (highlight)
            this._container.add_style_class_name('favorite');
        else
            this._container.remove_style_class_name('favorite');
    }
});

const TaskbarItem = GObject.registerClass(
class TaskbarItem extends Dash.DashItemContainer {
    _init(app, taskbar) {
        super._init();

        this.set({x_expand: false, y_expand: true});
        this.app = app;
        this._raisedClone = null;

        this.appIcon = new TaskbarAppIcon(app, taskbar);
        this.setChild(this.appIcon);

        this.connect('destroy', () => this._raisedClone?.destroy());
    }

    animateOutAndDestroy() {
        this._destroyClone();
        super.animateOutAndDestroy();
    }

    _destroyClone() {
        if (!this._raisedClone)
            return;

        const clone = this._raisedClone;
        this._raisedClone = null;
        this.appIcon.iconArea.opacity = 255;
        clone.destroy();
    }

    // The icon can not leave the panel, so a clone of it is animated instead
    _createClone() {
        const source = this.appIcon.iconArea;
        this._raisedClone = new Clutter.Clone({
            source,
            reactive: false,
        });
        this.updateClonePosition();
        source.opacity = 0;

        Main.uiGroup.insert_child_above(this._raisedClone, Main.layoutManager.panelBox);
    }

    updateClonePosition() {
        if (!this._raisedClone)
            return;

        const source = this.appIcon.iconArea;
        const [x, y] = source.get_transformed_position();
        const [width, height] = source.get_transformed_size();
        this._raisedClone.set_position(x, y);
        this._raisedClone.set_size(width, height);
    }

    setRaised(raised) {
        if (raised && !this.animatingOut && this.mapped) {
            if (!this._raisedClone)
                this._createClone();
            this._raisedClone.ease({
                translation_y: -this._raisedClone.height * HOVER_TRAVEL,
                duration: HOVER_ANIMATION_TIME,
                mode: Clutter.AnimationMode.EASE_OUT_QUAD,
            });
        } else if (this._raisedClone) {
            this._raisedClone.ease({
                translation_y: 0,
                duration: this.mapped ? HOVER_ANIMATION_TIME : 0,
                mode: Clutter.AnimationMode.EASE_OUT_QUAD,
                onComplete: () => this._destroyClone(),
            });
        }
    }
});

// Stands for an app that is dragged to the taskbar from somewhere else
const DragPlaceholder = GObject.registerClass(
class DragPlaceholder extends St.Bin {
    _init(source) {
        super._init({
            style_class: 'taskbar-drag-placeholder',
            y_expand: true,
        });

        this.app = source.app;

        const {scaleFactor} = St.ThemeContext.get_for_stage(global.stage);
        const size = ICON_SIZE * scaleFactor;
        this.set_child(new Clutter.Actor({
            layout_manager: new Clutter.BinLayout(),
            y_align: Clutter.ActorAlign.CENTER,
            width: size,
            height: size,
        }));
        const icon = this.app.create_icon_texture(ICON_SIZE);
        this.child.add_child(icon);
    }
});

export const TaskbarButton = GObject.registerClass(
class TaskbarButton extends PanelMenu.Button {
    constructor() {
        super(0.5, _('Taskbar'), true);

        this.set({
            reactive: false,
            can_focus: false,
            track_hover: false,
            accessible_role: Atk.Role.PANEL,
        });
        this.add_style_class_name('taskbar');

        this._shownInitially = false;
        this._hoverTimeoutId = 0;
        this._dragMonitor = null;
        this._dragCancelled = false;
        this._dragPlaceholder = null;
        this._emptyDropTarget = null;
        this._dragging = false;

        this.cycler = new WindowCycler();
        this.colors = new DominantColors();
        this.notifications = new NotificationsMonitor();
        this._appSystem = Shell.AppSystem.get_default();
        this._favorites = AppFavorites.getAppFavorites();

        this._dancers = new Set();
        this._danceTimeline = new Clutter.Timeline({
            actor: this,
            duration: DANCE_PERIOD,
            repeat_count: -1,
        });
        this._danceTimeline.connect('new-frame', () => this._dance());

        this._box = new St.BoxLayout({y_expand: true});
        this._box._delegate = {
            handleDragOver: this._handleDragOver.bind(this),
            acceptDrop: source => this.acceptDrop(source),
        };

        this._scrollView = new St.ScrollView({
            style_class: 'taskbar-scroll-view',
            hscrollbar_policy: St.PolicyType.EXTERNAL,
            vscrollbar_policy: St.PolicyType.NEVER,
            enable_mouse_scrolling: false,
            y_expand: true,
            child: this._box,
        });
        this._scrollView.connect('scroll-event',
            (actor, event) => this._onScrollEvent(event));
        this.add_child(this._scrollView);

        const {hadjustment} = this._scrollView;
        hadjustment.connectObject(
            'changed', () => this._onScrollSizeChanged(),
            'notify::value', () => this._onIconsMoved(),
            this);
        this._box.connect('notify::allocation', () => this._onIconsMoved());
        this.connect('notify::allocation', () => this._onIconsMoved());

        this._workId = Main.initializeDeferredWork(this._box, () => this._redisplay());

        this._appSystem.connectObject(
            'installed-changed', () => this._queueRedisplay(),
            'app-state-changed', () => this._queueRedisplay(),
            this);
        this._favorites.connectObject('changed',
            () => this._queueRedisplay(), this);
        global.window_manager.connectObject('switch-workspace',
            () => this._trackWorkspace(), this);
        this._trackWorkspace();

        Main.overview.connectObject(
            'item-drag-begin', () => this._onItemDragBegin(),
            'item-drag-end', () => this._onItemDragEnd(),
            'item-drag-cancelled', () => this._onItemDragCancelled(),
            this);

        // The taskbar takes the place of the dash
        Main.layoutManager.connectObject('startup-prepared', () => {
            const {scaleFactor} = St.ThemeContext.get_for_stage(global.stage);
            Main.overview.dash.hide();
            Main.overview.dash.height = OVERVIEW_BOTTOM_SPACE * scaleFactor;
        }, this);

        this.connect('destroy', () => this._onTaskbarDestroy());
    }

    _onTaskbarDestroy() {
        if (this._hoverTimeoutId)
            GLib.source_remove(this._hoverTimeoutId);
        this._hoverTimeoutId = 0;

        if (this._dragMonitor)
            DND.removeDragMonitor(this._dragMonitor);
        this._dragMonitor = null;

        this._workspace?.disconnectObject(this);
        this._workspace = null;

        this._danceTimeline.stop();
        this.cycler.destroy();
        this.colors.destroy();
        this.notifications.destroy();
    }

    _trackWorkspace() {
        this._workspace?.disconnectObject(this);
        this._workspace = global.workspace_manager.get_active_workspace();
        this._workspace.connectObject(
            'window-added', () => this._queueRedisplay(),
            'window-removed', () => this._queueRedisplay(),
            this);
    }

    _queueRedisplay() {
        Main.queueDeferredWork(this._workId);
    }

    // The children that stand for an app, in order
    _getItems() {
        return this._box.get_children().filter(c => c.app && !c.animatingOut);
    }

    _getApps() {
        const favorites = this._favorites.getFavorites();
        const getPosition = app =>
            Math.min(...getTaskbarWindows(app).map(getWindowPosition));
        const running = this._appSystem.get_running()
            .filter(app => !favorites.includes(app) && getTaskbarWindows(app).length > 0)
            .sort((a, b) => getPosition(a) - getPosition(b));

        return [...favorites, ...running];
    }

    _createItem(app) {
        const item = new TaskbarItem(app, this);
        const {appIcon} = item;

        // Owned by the icon, which drops all handlers when it is destroyed
        appIcon._draggable.connect('drag-begin', () => {
            item.setRaised(false);
            appIcon.opacity = 0;
        });
        appIcon._draggable.connect('drag-end', () => (appIcon.opacity = 255));

        appIcon.connect('notify::hover', () => {
            this._cancelHoverScroll();

            const dragged = appIcon.opacity === 0;
            item.setRaised(appIcon.hover && !dragged);

            if (appIcon.hover) {
                this._hoverTimeoutId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, HOVER_SCROLL_DELAY, () => {
                    this._hoverTimeoutId = 0;
                    this._scrollToItem(item);
                    return GLib.SOURCE_REMOVE;
                });
                GLib.Source.set_name_by_id(this._hoverTimeoutId, '[gnome-shell] Taskbar scroll');
            }
        });
        appIcon.connect('key-focus-in',
            () => this._scrollToItem(item));
        appIcon.connect('destroy', () => this._cancelHoverScroll());

        return item;
    }

    _scrollToItem(item) {
        const {hadjustment} = this._scrollView;
        const [value, , upper, , , pageSize] = hadjustment.get_values();
        if (upper <= pageSize)
            return;

        // Keep the item clear of the faded edges
        const margin = this._scrollView.get_effect('fade')?.fade_margins.left ?? 0;
        const {x1, x2} = item.allocation;

        let newValue = value;
        if (x1 < value + margin)
            newValue = Math.max(0, x1 - margin);
        else if (x2 > value + pageSize - margin)
            newValue = Math.min(upper - pageSize, x2 + margin - pageSize);

        if (newValue !== value) {
            hadjustment.ease(newValue, {
                mode: Clutter.AnimationMode.EASE_OUT_QUAD,
                duration: ANIMATION_TIME,
            });
        }
    }

    _cancelHoverScroll() {
        if (this._hoverTimeoutId)
            GLib.source_remove(this._hoverTimeoutId);
        this._hoverTimeoutId = 0;
    }

    _redisplay() {
        // The order is up to the user during a drag
        if (this._dragging)
            return;

        const apps = this._getApps();
        const items = new Map();

        for (const item of this._getItems()) {
            if (apps.includes(item.app)) {
                items.set(item.app, item);
            } else if (this._shownInitially) {
                item.animateOutAndDestroy();
            } else {
                item.destroy();
            }
        }

        let previous = null;
        for (const app of apps) {
            let item = items.get(app);
            if (!item) {
                item = this._createItem(app);
                this._box.insert_child_above(item, previous);
                if (!previous)
                    this._box.set_child_at_index(item, 0);
                item.show(this._shownInitially);
            } else {
                const current = this._getItems();
                if (current[current.indexOf(item) - 1] !== (previous ?? undefined)) {
                    if (previous)
                        this._box.set_child_above_sibling(item, previous);
                    else
                        this._box.set_child_at_index(item, 0);
                }
            }
            previous = item;
        }

        this._shownInitially = true;
    }

    _onScrollSizeChanged() {
        const {upper, pageSize} = this._scrollView.hadjustment;
        if (Math.floor(upper) > pageSize)
            this._scrollView.add_style_class_name('overflowing');
        else
            this._scrollView.remove_style_class_name('overflowing');
    }

    _onIconsMoved() {
        for (const child of this._box) {
            child.appIcon?.queueUpdateGeometry();
            child.updateClonePosition?.();
        }
    }

    _onScrollEvent(event) {
        if (event.get_flags() & Clutter.EventFlags.FLAG_POINTER_EMULATED)
            return Clutter.EVENT_STOP;

        let delta;
        switch (event.get_scroll_direction()) {
        case Clutter.ScrollDirection.UP:
        case Clutter.ScrollDirection.LEFT:
            delta = -1;
            break;
        case Clutter.ScrollDirection.DOWN:
        case Clutter.ScrollDirection.RIGHT:
            delta = 1;
            break;
        case Clutter.ScrollDirection.SMOOTH: {
            const [dx, dy] = event.get_scroll_delta();
            delta = dx + dy;
            break;
        }
        default:
            return Clutter.EVENT_PROPAGATE;
        }

        this._scrollView.hadjustment.adjust_for_scroll_event(delta);
        return Clutter.EVENT_STOP;
    }

    // Icons of apps that need attention shake for a moment every few seconds
    setDancing(actor, dancing) {
        if (dancing === this._dancers.has(actor))
            return;

        if (dancing) {
            this._dancers.add(actor);
            this._danceTimeline.start();
        } else {
            this._dancers.delete(actor);
            actor.rotation_angle_z = 0;
            if (this._dancers.size === 0)
                this._danceTimeline.stop();
        }
    }

    _dance() {
        const progress = this._danceTimeline.get_progress();
        const angle = progress < 1 / 6
            ? DANCE_ANGLE * Math.sin(progress * 24 * Math.PI) : 0;
        for (const actor of this._dancers)
            actor.rotation_angle_z = angle;
    }

    _onItemDragBegin() {
        this._dragCancelled = false;
        this._dragging = true;
        this._dragMonitor = {
            dragMotion: this._onItemDragMotion.bind(this),
        };
        DND.addDragMonitor(this._dragMonitor);

        if (this._box.get_n_children() === 0) {
            this._emptyDropTarget = new St.Widget({
                style_class: 'empty-dash-drop-target',
                width: this.height,
            });
            this._box.add_child(this._emptyDropTarget);
        }

        this._setPinnedHighlight(true);
    }

    _onItemDragCancelled() {
        this._dragCancelled = true;
        this._endItemDrag();
    }

    _onItemDragEnd() {
        if (!this._dragCancelled)
            this._endItemDrag();
    }

    _endItemDrag() {
        this._dragging = false;
        if (this._dragMonitor)
            DND.removeDragMonitor(this._dragMonitor);
        this._dragMonitor = null;

        this._clearDragPlaceholder();
        this._emptyDropTarget?.destroy();
        this._emptyDropTarget = null;

        this._setPinnedHighlight(false);
        this._queueRedisplay();
    }

    _setPinnedHighlight(highlight) {
        for (const {app, appIcon} of this._getItems()) {
            appIcon?.setPinnedHighlight(
                highlight && this._favorites.isFavorite(app.get_id()));
        }
    }

    _onItemDragMotion(dragEvent) {
        const {targetActor} = dragEvent;
        if (targetActor !== Main.panel && !this._box.contains(targetActor))
            this._clearDragPlaceholder();

        return DND.DragMotionResult.CONTINUE;
    }

    _clearDragPlaceholder() {
        this._dragPlaceholder?.destroy();
        this._dragPlaceholder = null;
    }

    _canPin(source) {
        return source instanceof AppDisplay.AppIcon &&
            !source.app.is_window_backed() &&
            global.settings.is_writable('favorite-apps');
    }

    // The child of the box that stands for the dragged app
    _getDragItem(source) {
        return this._dragPlaceholder ??
            this._getItems().find(item => item.app === source.app) ?? null;
    }

    _ensureDragItem(source) {
        let dragItem = this._getDragItem(source);
        if (!dragItem) {
            dragItem = this._dragPlaceholder = new DragPlaceholder(source);
            this._box.add_child(dragItem);
        }
        return dragItem;
    }

    _handleDragOver(source, _actor, x, _y, _time) {
        if (source === Main.xdndHandler)
            return DND.DragMotionResult.CONTINUE;

        if (!this._canPin(source))
            return DND.DragMotionResult.NO_DROP;

        const dragItem = this._ensureDragItem(source);
        const items = this._getItems();
        const dragIndex = items.indexOf(dragItem);
        const hoveredIndex = items.findIndex(
            item => x >= item.allocation.x1 && x <= item.allocation.x2);

        if (hoveredIndex >= 0 && hoveredIndex !== dragIndex) {
            const hovered = items[hoveredIndex];
            const {x1, x2} = hovered.allocation;
            // Items don't move back and forth, as this does nothing while the
            // pointer is over the half of a neighbor that is closer
            if (x < (x1 + x2) / 2) {
                if (hoveredIndex !== dragIndex + 1)
                    this._box.set_child_below_sibling(dragItem, hovered);
            } else if (hoveredIndex !== dragIndex - 1) {
                this._box.set_child_above_sibling(dragItem, hovered);
            }
        }

        return DND.DragMotionResult.MOVE_DROP;
    }

    // Called for drags over the free space after the last app
    handleDragOverEnd(source) {
        if (!this._canPin(source))
            return DND.DragMotionResult.NO_DROP;

        const dragItem = this._ensureDragItem(source);
        this._box.set_child_at_index(dragItem, -1);

        return DND.DragMotionResult.MOVE_DROP;
    }

    acceptDrop(source) {
        if (!this._canPin(source))
            return false;

        const dragItem = this._getDragItem(source);
        if (!dragItem)
            return false;

        const id = source.app.get_id();
        const items = this._getItems();
        const index = items.indexOf(dragItem);
        const isFavorite = item => this._favorites.isFavorite(item.app.get_id());
        const wasFavorite = isFavorite(dragItem);
        const nFavorites = items.filter(isFavorite).length;
        const position = items.slice(0, index).filter(isFavorite).length;

        // Remember the order of the running apps
        let windowPosition = 0;
        items.flatMap(item => getTaskbarWindows(item.app).sort(compareWindows))
            .forEach(w => (w._taskbarPosition = windowPosition++));

        if (index < nFavorites || (this._dragPlaceholder && index <= nFavorites)) {
            if (!wasFavorite)
                this._favorites.addFavoriteAtPos(id, position);
            else if (this._favorites.getFavorites().indexOf(source.app) !== position)
                this._favorites.moveFavoriteToPos(id, position);
        } else if (wasFavorite) {
            this._favorites.removeFavorite(id);
        }

        return true;
    }
});
