// Adapted from the AppIndicator and KStatusNotifierItem Support extension
// (https://github.com/ubuntu/gnome-shell-extension-appindicator)
// SPDX-License-Identifier: GPL-2.0-or-later

import Clutter from 'gi://Clutter';
import Cogl from 'gi://Cogl';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import GObject from 'gi://GObject';
import St from 'gi://St';

import {isCancelled} from './item.js';

Gio._promisify(Gio.File.prototype, 'load_bytes_async');

const ICON_SIZE = 16;
const OVERLAY_SIZE = 10;
const MAX_FILE_SIZE = 4 * 1024 * 1024;
const FALLBACK_ICON_NAME = 'image-loading-symbolic';

let _defaultTheme = null;

/**
 * @returns {St.IconTheme} an icon theme that follows the user's settings
 */
function getDefaultTheme() {
    _defaultTheme ??= new St.IconTheme();
    return _defaultTheme;
}

/**
 * @param {GLib.Variant} pixmaps - images in all available sizes, as a(iiay)
 * @param {number} size - the wanted size in physical pixels
 * @returns {St.ImageContent | null}
 */
function createPixmapIcon(pixmaps, size) {
    const images = [];
    for (let i = 0; i < pixmaps.n_children(); i++) {
        const image = pixmaps.get_child_value(i);
        const width = image.get_child_value(0).get_int32();
        const height = image.get_child_value(1).get_int32();
        const data = image.get_child_value(2);
        if (width > 0 && height > 0 && data.get_size() >= width * height * 4)
            images.push({width, height, data});
    }

    if (images.length === 0)
        return null;

    // Prefer the smallest one that doesn't need to be enlarged
    images.sort((a, b) => a.width * a.height - b.width * b.height);
    const {width, height, data} =
        images.find(i => i.width >= size && i.height >= size) ?? images.at(-1);

    const coglContext = global.stage.context.get_backend().get_cogl_context();
    const content = St.ImageContent.new_with_preferred_size(width, height);
    content.set_bytes(coglContext, data.get_data_as_bytes(),
        Cogl.PixelFormat.ARGB_8888, width, height, width * 4);
    return content;
}

export const StatusNotifierIcon = GObject.registerClass(
class StatusNotifierIcon extends St.Widget {
    constructor(item) {
        super({
            style_class: 'tray-item-icon',
            layout_manager: new Clutter.BinLayout(),
            y_align: Clutter.ActorAlign.CENTER,
        });

        this._item = item;
        this._cancellable = null;
        this._customTheme = null;
        this._customThemePath = null;

        this._icon = new St.Icon({
            icon_size: ICON_SIZE,
            fallback_icon_name: FALLBACK_ICON_NAME,
        });
        this.add_child(this._icon);

        this._overlay = new St.Icon({
            icon_size: OVERLAY_SIZE,
            x_expand: true,
            y_expand: true,
            x_align: Clutter.ActorAlign.END,
            y_align: Clutter.ActorAlign.END,
            visible: false,
        });
        this.add_child(this._overlay);

        item.connectObject('icon-changed', () => this._update(), this);
        getDefaultTheme().connectObject('changed', () => this._update(), this);
        this.connect('notify::resource-scale', () => this._update());
        St.ThemeContext.get_for_stage(global.stage).connectObject(
            'notify::scale-factor', () => this._update(), this);
        this.connect('destroy', () => this._cancellable?.cancel());

        this._update();
    }

    _update() {
        this._cancellable?.cancel();
        this._cancellable = new Gio.Cancellable();

        this._updateAsync(this._cancellable).catch(e => {
            if (!isCancelled(e))
                logError(e, `Failed to update the tray icon ${this._item.id}`);
        });
    }

    async _updateAsync(cancellable) {
        const {icon, overlayIcon} = this._item;
        const [gicon, overlay] = await Promise.all([
            icon ? this._createIcon(icon, ICON_SIZE, cancellable) : null,
            overlayIcon ? this._createIcon(overlayIcon, OVERLAY_SIZE, cancellable) : null,
        ]);

        if (cancellable.is_cancelled())
            return;

        this._icon.gicon = gicon;
        this._overlay.gicon = overlay;
        this._overlay.visible = !!overlay;
    }

    async _createIcon({name, pixmaps, themePath}, size, cancellable) {
        const {scaleFactor} = St.ThemeContext.get_for_stage(global.stage);
        const scale = Math.max(1, Math.ceil(this.get_resource_scale() * scaleFactor));

        // Not specified, but some applications use the path of a file
        if (name.startsWith('/')) {
            const icon = await this._loadFile(name, cancellable);
            if (icon)
                return icon;
        } else if (name) {
            name = name.replace(/\.(svg|png)$/, '');

            const path = this._lookupCustomIcon(name, themePath, size, scale);
            const icon = path ? await this._loadFile(path, cancellable) : null;
            if (icon)
                return icon;

            const info = getDefaultTheme().lookup_icon_for_scale(name,
                size, scale, St.IconLookupFlags.GENERIC_FALLBACK);
            if (info || !pixmaps)
                return Gio.ThemedIcon.new_with_default_fallbacks(name);
        }

        return pixmaps ? createPixmapIcon(pixmaps, size * scale) : null;
    }

    _lookupCustomIcon(name, themePath, size, scale) {
        if (!themePath || getDefaultTheme().get_search_path().includes(themePath))
            return null;

        if (this._customThemePath !== themePath) {
            this._customTheme = new St.IconTheme();
            this._customTheme.set_search_path([themePath]);
            this._customThemePath = themePath;
        }

        const info = this._customTheme.lookup_icon_for_scale(name,
            size, scale, St.IconLookupFlags.GENERIC_FALLBACK);
        return info?.get_filename() ?? null;
    }

    async _loadFile(path, cancellable) {
        const file = Gio.File.new_for_path(path);

        // Only recognized as symbolic by the name of the file
        if (/-symbolic(-ltr|-rtl)?\.(svg|symbolic\.png)$/.test(path))
            return new Gio.FileIcon({file});

        // Applications change the contents of their files, while the shell
        // would keep a file icon in its cache for ever
        try {
            const info = await file.query_info_async(
                'standard::type,standard::size', Gio.FileQueryInfoFlags.NONE,
                GLib.PRIORITY_DEFAULT, cancellable);
            if (info.get_file_type() !== Gio.FileType.REGULAR ||
                info.get_size() > MAX_FILE_SIZE)
                return null;

            const [bytes] = await file.load_bytes_async(cancellable);
            return Gio.BytesIcon.new(bytes);
        } catch (e) {
            if (isCancelled(e))
                throw e;
            console.debug(`Failed to load the tray icon ${path}: ${e.message}`);
            return null;
        }
    }
});
