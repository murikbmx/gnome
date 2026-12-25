// The strip at the end of the panel that shows the desktop.
//
// Based on panel.js of the Dash to Panel extension
// (https://github.com/home-sweet-gnome/dash-to-panel), which in turn is based
// on code from the Dash to Dock extension by micheleg and the Taskbar
// extension by Zorin OS.
//
// SPDX-License-Identifier: GPL-2.0-or-later

import Atk from 'gi://Atk';
import Clutter from 'gi://Clutter';
import GLib from 'gi://GLib';
import GObject from 'gi://GObject';
import Meta from 'gi://Meta';
import Shell from 'gi://Shell';
import St from 'gi://St';

import * as Main from './main.js';
import * as PanelMenu from './panelMenu.js';

const PEEK_DELAY = 400;
const PEEK_ANIMATION_TIME = 300;
const FOCUS_SETTLE_TIME = 20;

export class ShowDesktopButton extends PanelMenu.Button {
    static {
        GObject.registerClass(this);
    }

    constructor() {
        super(0.5, _('Show Desktop'), true);

        this.accessible_role = Atk.Role.PUSH_BUTTON;
        this.add_style_class_name('show-desktop-button');

        this.add_child(new St.Widget({
            style_class: 'show-desktop-strip',
            y_expand: true,
        }));

        this._peekTimeoutId = 0;
        this._focusTimeoutId = 0;
        this._peekedActors = new Map();
        this._restoreWindows = null;

        this.connect('notify::hover', () => this._onHoverChanged());
        global.window_manager.connectObject('switch-workspace',
            () => this._stopPeeking(), this);
        this.connect('destroy', () => {
            this._stopPeeking();
            this._forgetWindows();
        });
    }

    vfunc_event(event) {
        const type = event.type();
        if (type === Clutter.EventType.BUTTON_PRESS ||
            type === Clutter.EventType.TOUCH_BEGIN) {
            this.toggleDesktop();
            return Clutter.EVENT_STOP;
        }

        return Clutter.EVENT_PROPAGATE;
    }

    vfunc_key_press_event(event) {
        const symbol = event.get_key_symbol();
        if (symbol === Clutter.KEY_Return || symbol === Clutter.KEY_space) {
            this.toggleDesktop();
            return Clutter.EVENT_STOP;
        }

        return super.vfunc_key_press_event(event);
    }

    get canRestore() {
        return !!this._restoreWindows?.length;
    }

    _onHoverChanged() {
        if (!this.hover) {
            this._stopPeeking();
            return;
        }

        if (this._peekTimeoutId)
            return;

        this._peekTimeoutId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, PEEK_DELAY, () => {
            this._peekTimeoutId = 0;
            this._startPeeking();
            return GLib.SOURCE_REMOVE;
        });
        GLib.Source.set_name_by_id(this._peekTimeoutId, '[gnome-shell] ShowDesktopButton peek');
    }

    _cancelPeek() {
        if (this._peekTimeoutId)
            GLib.source_remove(this._peekTimeoutId);
        this._peekTimeoutId = 0;
    }

    _startPeeking() {
        if (Main.overview.visible)
            return;

        const workspace = global.workspace_manager.get_active_workspace();
        const windows = workspace.list_windows().filter(w =>
            !w.minimized && w.get_window_type() !== Meta.WindowType.DESKTOP);
        windows.forEach(window => {
            // Fade the contents instead of the window actor, whose opacity
            // belongs to the window manager. The shadow of X11 windows
            // is drawn by the actor itself, so there is no other way there.
            const windowActor = window.get_compositor_private();
            const actor = window.get_client_type() === Meta.WindowClientType.X11
                ? windowActor : windowActor?.get_first_child();
            if (!actor || this._peekedActors.has(actor))
                return;

            this._peekedActors.set(actor, actor.opacity);
            actor.connectObject('destroy',
                () => this._peekedActors.delete(actor), this);
            actor.ease({
                opacity: 0,
                duration: PEEK_ANIMATION_TIME,
                mode: Clutter.AnimationMode.EASE_OUT_QUAD,
            });
        });
    }

    _stopPeeking() {
        this._cancelPeek();

        for (const [actor, opacity] of this._peekedActors) {
            actor.disconnectObject(this);
            actor.ease({
                opacity,
                duration: PEEK_ANIMATION_TIME,
                mode: Clutter.AnimationMode.EASE_OUT_QUAD,
            });
        }
        this._peekedActors.clear();
    }

    _forgetWindows() {
        if (this._focusTimeoutId)
            GLib.source_remove(this._focusTimeoutId);
        this._focusTimeoutId = 0;

        Shell.WindowTracker.get_default().disconnectObject(this);
        this._restoreWindows = null;
    }

    toggleDesktop() {
        // The desktop is about to be shown for real
        this._cancelPeek();

        const workspace = global.workspace_manager.get_active_workspace();
        const windows = workspace.list_windows();

        if (this.canRestore) {
            const restoreWindows = this._restoreWindows;
            this._forgetWindows();
            this._stopPeeking();
            restoreWindows.filter(w => windows.includes(w))
                .forEach(w => Main.activateWindow(w));
        } else {
            this._forgetWindows();
            this._restoreWindows = global.display.sort_windows_by_stacking(
                windows.filter(w => w.showing_on_its_workspace() && !w.skip_taskbar));
            this._restoreWindows.forEach(w => w.minimize());

            // Minimizing changes the focus as well, only start watching it
            // once that has settled.
            this._focusTimeoutId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, FOCUS_SETTLE_TIME, () => {
                this._focusTimeoutId = 0;
                Shell.WindowTracker.get_default().connectObject('notify::focus-app',
                    () => this._forgetWindows(), this);
                return GLib.SOURCE_REMOVE;
            });
            GLib.Source.set_name_by_id(this._focusTimeoutId, '[gnome-shell] ShowDesktopButton focus');
        }

        Main.overview.hide();
    }
}
