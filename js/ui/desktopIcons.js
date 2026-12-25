// The icons on the desktop.
//
// The icons are drawn by a separate GTK program (see desktop-icons/), which
// shows one window for each monitor. This is the compositor's side: it runs
// the program, tells it the geometry of the monitors and turns its windows
// into desktop windows.
//
// Based on extension.js, visibleArea.js and emulateX11WindowType.js of the
// Desktop Icons NG extension (https://gitlab.com/rastersoft/desktop-icons-ng)
// Copyright (C) 2019-2020 Sergio Costas (rastersoft@gmail.com)
// Based on code original (C) Carlos Soriano
//
// SPDX-License-Identifier: GPL-3.0-only

import Clutter from 'gi://Clutter';
import GLib from 'gi://GLib';
import Gio from 'gi://Gio';
import Meta from 'gi://Meta';
import Shell from 'gi://Shell';
import St from 'gi://St';

import * as Config from '../misc/config.js';
import {BlurBackdrop} from './blurBackdrop.js';
import * as Main from './main.js';

Gio._promisify(Gio.OutputStream.prototype, 'write_all_async');

const MENU_BLUR_RADIUS = 80;
// The same as in desktop-icons/stylesheet.css
const MENU_CORNER_RADIUS = 8;
// The same as in desktop-icons/menus.js, it is only used on X11
const MENU_TITLE = 'gnome-shell-desktop-icons-menu';

const MIN_RESTART_DELAY = 1000;
const MAX_RESTART_DELAY = 60000;
// A program that ran for this long was working, forget previous crashes
const STABLE_RUN_TIME = 30000;

export class DesktopIcons {
    constructor() {
        this._settings = new Gio.Settings({
            schema_id: 'org.gnome.shell.desktop-icons',
        });

        this._subprocess = null;
        // Only used on Wayland
        this._client = null;
        this._stdin = null;
        this._pendingMessage = null;
        this._writing = false;
        this._windows = new Map();
        this._shownWindows = new WeakSet();
        this._monitors = [];
        this._restartDelay = MIN_RESTART_DELAY;
        this._restartId = 0;
        this._startTime = 0;
        this._ready = false;
    }

    // Called once from main.js after the layout manager has been initialised
    init() {
        const id = Main.layoutManager.connect('startup-complete', () => {
            Main.layoutManager.disconnect(id);
            this._ready = true;
            this._sync();
        });

        Main.sessionMode.connect('updated', () => this._sync());
        this._settings.connect('changed::enabled', () => this._sync());

        Main.layoutManager.connect('monitors-changed', () => this._updateGeometry());
        global.display.connect('workareas-changed', () => this._updateGeometry());
        St.ThemeContext.get_for_stage(global.stage).connect('notify::scale-factor',
            () => this._updateGeometry());

        global.display.connect('window-created',
            (_display, window) => this._onWindowCreated(window));
        global.connect('shutdown', () => {
            this._ready = false;
            this._stop();
        });
    }

    get _shouldRun() {
        const {hasWindows, isLocked, isGreeter} = Main.sessionMode;
        return this._ready && hasWindows && !isLocked && !isGreeter &&
            this._settings.get_boolean('enabled');
    }

    _sync() {
        if (!this._shouldRun) {
            this._stop();
            this._restartDelay = MIN_RESTART_DELAY;
        } else if (!this._subprocess && !this._restartId) {
            this._start();
        }
    }

    _start() {
        const launcher = new Gio.SubprocessLauncher({
            flags: Gio.SubprocessFlags.STDIN_PIPE,
        });
        launcher.set_cwd(GLib.get_home_dir());

        const argv = [
            GLib.build_filenamev([Config.LIBEXECDIR, 'gnome-shell-desktop-icons']),
        ];

        try {
            if (Meta.is_wayland_compositor()) {
                this._client = Meta.WaylandClient.new(global.context, launcher);
                this._subprocess = this._client.spawnv(global.display, argv);
            } else {
                this._subprocess = launcher.spawnv(argv);
            }
        } catch (e) {
            this._forgetClient();
            logError(e, 'Failed to start the desktop icons');
            this._scheduleRestart();
            return;
        } finally {
            launcher.close();
        }

        const subprocess = this._subprocess;
        this._stdin = subprocess.get_stdin_pipe();
        this._startTime = GLib.get_monotonic_time();
        subprocess.wait_async(null, (o, res) => {
            try {
                o.wait_finish(res);
            } catch (e) {
                logError(e);
            }
            if (this._subprocess === subprocess)
                this._onExited();
        });

        this._updateGeometry();
    }

    _stop() {
        if (this._restartId)
            GLib.source_remove(this._restartId);
        this._restartId = 0;

        const subprocess = this._subprocess;
        this._forgetClient();
        // SIGTERM
        subprocess?.send_signal(15);
    }

    _forgetClient() {
        this._subprocess = null;
        this._client = null;
        this._stdin = null;
        this._pendingMessage = null;
        this._writing = false;
    }

    _onExited() {
        this._forgetClient();

        const runTime = (GLib.get_monotonic_time() - this._startTime) / 1000;
        if (runTime >= STABLE_RUN_TIME)
            this._restartDelay = MIN_RESTART_DELAY;

        console.warn(`The desktop icons exited, restarting in ${this._restartDelay} ms`);
        this._scheduleRestart();
    }

    _scheduleRestart() {
        this._restartId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, this._restartDelay, () => {
            this._restartId = 0;
            this._sync();
            return GLib.SOURCE_REMOVE;
        });
        GLib.Source.set_name_by_id(this._restartId, '[gnome-shell] DesktopIcons restart');
        this._restartDelay = Math.min(this._restartDelay * 2, MAX_RESTART_DELAY);
    }

    // The program is told about the monitors on its standard input, one line
    // of JSON for each change. It exits when that gets closed, so it never
    // outlives the shell.
    _updateGeometry() {
        // There can be no monitors for a moment while they are reconfigured
        if (!this._subprocess || Main.layoutManager.monitors.length === 0)
            return;

        const workspace = global.workspace_manager.get_active_workspace();
        const {scaleFactor} = St.ThemeContext.get_for_stage(global.stage);

        this._monitors = Main.layoutManager.monitors.map(monitor => {
            const {index, x, y, width, height} = monitor;
            const area = workspace.get_work_area_for_monitor(index);
            return {
                title: `${_('Desktop Icons')} ${index + 1}`,
                primary: index === Main.layoutManager.primaryIndex,
                scaleFactor,
                x, y, width, height,
                marginTop: area.y - y,
                marginLeft: area.x - x,
                marginBottom: y + height - area.y - area.height,
                marginRight: x + width - area.x - area.width,
            };
        });

        this._pendingMessage = `${JSON.stringify(this._monitors)}\n`;
        this._writeMessage().catch(logError);

        for (const window of this._windows.keys())
            this._placeWindow(window);
    }

    async _writeMessage() {
        if (this._writing)
            return;

        const stdin = this._stdin;
        this._writing = true;
        try {
            while (this._pendingMessage && this._stdin === stdin) {
                const bytes = new TextEncoder().encode(this._pendingMessage);
                this._pendingMessage = null;
                // eslint-disable-next-line no-await-in-loop
                await stdin.write_all_async(bytes, GLib.PRIORITY_DEFAULT, null);
            }
        } catch (e) {
            // The program is gone, which is handled when waiting for it
            if (!e.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.BROKEN_PIPE))
                throw e;
        } finally {
            if (this._stdin === stdin)
                this._writing = false;
        }
    }

    _ownsWindow(window) {
        if (!this._subprocess)
            return false;
        if (this._client)
            return this._client.owns_window(window);
        return `${window.get_pid()}` === this._subprocess.get_identifier();
    }

    _onWindowCreated(window) {
        if (!this._ownsWindow(window))
            return;

        const addBackdrop = () => {
            if (this._isMenu(window))
                this._addMenuBackdrop(window);
        };
        // The type and the parent of a popup aren't known before it is shown.
        // On X11 it is visible already, and there is no signal for that.
        if (window.is_override_redirect()) {
            global.compositor.get_laters().add(Meta.LaterType.BEFORE_REDRAW, () => {
                addBackdrop();
                return GLib.SOURCE_REMOVE;
            });
            return;
        }
        window.connectObject('shown', addBackdrop, this);

        // The program has dialogs as well. The title is what tells its desktop
        // windows from those, it is set after the window has been created but
        // before it is shown.
        if (!this._adoptWindow(window)) {
            const id = window.connect('notify::title', () => {
                if (this._adoptWindow(window))
                    window.disconnect(id);
            });
        }
    }

    _isMenu(window) {
        // On X11 neither the type nor the parent is known, so the program
        // gives its menus a title
        if (!this._client)
            return window.is_override_redirect() && window.title === MENU_TITLE;

        if (window.get_window_type() !== Meta.WindowType.DROPDOWN_MENU)
            return false;

        // The parent of a submenu is another menu
        let parent = window.get_transient_for();
        while (parent && !this._windows.has(parent))
            parent = parent.get_transient_for();
        return !!parent;
    }

    // What the backdrop of a menu consists of. The menu itself can't be a part
    // of it. It is in the window group on Wayland, and above it on X11.
    _getActorsBelowMenu(actor) {
        const isBelow = a => a !== actor && a.visible;
        if (this._client)
            return global.window_group.get_children().filter(isBelow);

        const menus = global.top_window_group.get_children().filter(
            a => isBelow(a) && a.meta_window && this._isMenu(a.meta_window));
        return [global.window_group, ...menus];
    }

    // The menus are windows of the program, that are translucent when the
    // setting is enabled
    _addMenuBackdrop(window) {
        const actor = window.get_compositor_private();
        if (!actor || !global.settings.get_boolean('blur-effects'))
            return;

        const backdrop = new BlurBackdrop({
            sources: this._getActorsBelowMenu(actor),
            blurRadius: MENU_BLUR_RADIUS,
            cornerRadius: MENU_CORNER_RADIUS,
        });
        actor.insert_child_at_index(backdrop, 0);

        actor.connectObject('notify::allocation',
            () => backdrop.updateOffset(), backdrop);

        // On X11 the window has no shadow, see desktop-icons/stylesheet.css
        if (!this._client) {
            backdrop.add_constraint(new Clutter.BindConstraint({
                source: actor,
                coordinate: Clutter.BindCoordinate.SIZE,
            }));
            return;
        }

        const update = () => {
            const frame = window.get_frame_rect();
            const buffer = window.get_buffer_rect();
            backdrop.set_position(frame.x - buffer.x, frame.y - buffer.y);
            backdrop.set_size(frame.width, frame.height);
            backdrop.updateOffset();
        };
        window.connectObject(
            'size-changed', update,
            'position-changed', update, backdrop);
        update();
    }

    _adoptWindow(window) {
        if (!this._monitors.some(m => m.title === window.title))
            return false;

        // This is all it takes to keep the window below all others, on all
        // workspaces, and out of the overview and of window lists.
        if (this._client)
            this._client.make_desktop(window);
        else
            Shell.util_make_x11_window_desktop(window);
        window.stick();

        this._windows.set(window, window.title);
        window.connect('unmanaged', () => this._windows.delete(window));
        // Until it is shown, a window can only be placed by changing its
        // initial configuration.
        window.connect('configure', (_window, config) => {
            const area = this._getArea(window);
            if (area && config.get_is_initial()) {
                config.set_position(area.x, area.y);
                config.set_size(area.width, area.height);
            }
        });
        window.connect('shown', () => {
            this._shownWindows.add(window);
            this._placeWindow(window);
        });
        window.connect('notify::minimized', () => {
            if (window.minimized)
                window.unminimize();
        });
        return true;
    }

    // Clients are told not to be larger than the work area, and there is
    // nothing to show outside of it.
    _getArea(window) {
        const monitor = this._monitors.find(m => m.title === this._windows.get(window));
        if (!monitor)
            return null;

        const {marginLeft, marginTop, marginRight, marginBottom} = monitor;
        return {
            x: monitor.x + marginLeft,
            y: monitor.y + marginTop,
            width: monitor.width - marginLeft - marginRight,
            height: monitor.height - marginTop - marginBottom,
        };
    }

    _placeWindow(window) {
        const area = this._getArea(window);
        if (!area || !this._shownWindows.has(window))
            return;

        const {x, y, width, height} = area;
        window.move_resize_frame(false, x, y, width, height);
    }
}
