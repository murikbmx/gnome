import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Meta from 'gi://Meta';
import Mtk from 'gi://Mtk';
import Shell from 'gi://Shell';

import * as Main from './main.js';

const SAMPLE_HEIGHT = 3;
const RESAMPLE_INTERVAL = 1000;
const SETTLE_TIMEOUT = 150;

// Smaller changes are not worth a transition
const MIN_COLOR_DIFFERENCE = 6;
// Use the average when no color covers at least this part of the edge
const MIN_DOMINANT_SHARE = 0.35;
const LIGHT_LUMINANCE = 0.55;

/**
 * Gives the panel the color of the window that is maximized next to it.
 *
 * The color is taken from the edge of the window that touches the panel. It
 * is read from the window itself, so nothing that covers it gets in the way.
 */
export class PanelColor {
    constructor(panel, onChanged) {
        this._panel = panel;
        this._onChanged = onChanged;
        this._enabled = false;
        this._window = null;
        this._actor = null;
        this._color = null;
        this._timeoutId = 0;
        this._serial = 0;

        this._settings = new Gio.Settings({schema_id: 'org.gnome.shell'});
        this._settings.connectObject('changed::panel-adaptive-color',
            () => this._queueUpdate(SETTLE_TIMEOUT), panel);
        panel.connect('destroy', () => this.disable());
    }

    /** Whether the panel has the color of a window */
    get active() {
        return this._color !== null;
    }

    enable() {
        if (this._enabled)
            return;
        this._enabled = true;

        const update = () => this._queueUpdate(SETTLE_TIMEOUT);
        global.display.connectObject(
            'restacked', update,
            'notify::focus-window', update,
            'workareas-changed', update,
            this);
        global.window_manager.connectObject(
            'size-changed', update,
            'switch-workspace', update,
            'minimize', update,
            'destroy', update,
            this);
        Main.overview.connectObject(
            'showing', () => this._setColor(null),
            'hidden', update,
            this);

        update();
    }

    disable() {
        if (!this._enabled)
            return;
        this._enabled = false;

        global.display.disconnectObject(this);
        global.window_manager.disconnectObject(this);
        Main.overview.disconnectObject(this);
        if (this._timeoutId)
            GLib.source_remove(this._timeoutId);
        this._timeoutId = 0;

        this._setWindow(null);
    }

    _queueUpdate(delay) {
        if (!this._enabled || this._timeoutId)
            return;

        this._timeoutId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, delay, () => {
            this._timeoutId = 0;
            this._update();
            return GLib.SOURCE_REMOVE;
        });
        GLib.Source.set_name_by_id(this._timeoutId, '[gnome-shell] PanelColor');
    }

    _update() {
        if (Main.overview.visible)
            return;

        this._setWindow(this._findWindow());
        if (this._window)
            this._sample().catch(e => logError(e, 'Failed to read the color of a window'));
    }

    _findWindow() {
        const monitor = Main.layoutManager.primaryIndex;
        if (monitor < 0 || !this._settings.get_boolean('panel-adaptive-color'))
            return null;

        const workspace = global.workspace_manager.get_active_workspace();
        const windows = workspace.list_windows().filter(w =>
            w.get_monitor() === monitor &&
            w.maximized_horizontally && w.maximized_vertically &&
            w.get_window_type() !== Meta.WindowType.DESKTOP &&
            w.showing_on_its_workspace());

        return global.display.sort_windows_by_stacking(windows).at(-1) ?? null;
    }

    _setWindow(window) {
        const actor = window?.get_compositor_private() ?? null;
        if (this._actor !== actor) {
            this._actor?.disconnectObject(this);
            this._actor = actor;
            // Follow changes of the content, but not at the rate it is drawn
            this._actor?.connectObject(
                'damaged', () => this._queueUpdate(RESAMPLE_INTERVAL),
                'destroy', () => {
                    this._actor = null;
                    this._setWindow(null);
                }, this);
        }

        this._window = actor ? window : null;
        if (!this._window)
            this._setColor(null);
    }

    async _sample() {
        const serial = ++this._serial;
        const rect = this._window.get_frame_rect();
        const clip = new Mtk.Rectangle({
            x: rect.x,
            y: rect.y + rect.height - SAMPLE_HEIGHT,
            width: rect.width,
            height: SAMPLE_HEIGHT,
        });

        const texture = this._actor.paint_to_content(clip)?.get_texture();
        if (!texture)
            return;

        const stream = Gio.MemoryOutputStream.new_resizable();
        const pixbuf = await Shell.Screenshot.composite_to_stream(texture,
            0, 0, texture.get_width(), texture.get_height(),
            1, null, 0, 0, 1, stream);
        stream.close(null);

        // The window may have changed in the meantime
        if (serial === this._serial && this._window && !Main.overview.visible)
            this._setColor(this._getEdgeColor(pixbuf));
    }

    _getEdgeColor(pixbuf) {
        const pixels = pixbuf.get_pixels();
        const channels = pixbuf.get_n_channels();
        const rowstride = pixbuf.get_rowstride();
        const buckets = new Map();
        const total = [0, 0, 0, 0];
        let dominant = null;

        for (let y = 0; y < pixbuf.get_height(); y++) {
            for (let x = 0; x < pixbuf.get_width(); x += 2) {
                const i = y * rowstride + x * channels;
                // Skip shadows and rounded corners
                if (channels === 4 && pixels[i + 3] < 250)
                    continue;

                const rgb = [pixels[i], pixels[i + 1], pixels[i + 2]];
                const key = (rgb[0] >> 3) << 10 | (rgb[1] >> 3) << 5 | rgb[2] >> 3;
                let bucket = buckets.get(key);
                if (!bucket)
                    buckets.set(key, bucket = [0, 0, 0, 0]);

                for (const sum of [bucket, total]) {
                    rgb.forEach((c, n) => (sum[n] += c));
                    sum[3]++;
                }
                if (!dominant || bucket[3] > dominant[3])
                    dominant = bucket;
            }
        }

        if (!dominant)
            return null;

        const sum = dominant[3] / total[3] >= MIN_DOMINANT_SHARE ? dominant : total;
        return sum.slice(0, 3).map(c => Math.round(c / sum[3]));
    }

    _setColor(color) {
        if (!color) {
            this._serial++;
            if (!this._color)
                return;
            this._color = null;
            this._panel.set_style(null);
            this._panel.remove_style_class_name('light-window');
            this._onChanged();
            return;
        }

        if (this._color?.every((c, n) => Math.abs(c - color[n]) < MIN_COLOR_DIFFERENCE))
            return;

        this._color = color;
        this._panel.set_style(`background-color: rgb(${color.join(', ')});`);

        const [r, g, b] = color;
        if ((0.299 * r + 0.587 * g + 0.114 * b) / 255 > LIGHT_LUMINANCE)
            this._panel.add_style_class_name('light-window');
        else
            this._panel.remove_style_class_name('light-window');
        this._onChanged();
    }
}
