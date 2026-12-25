// An icon on the desktop
//
// Part of the GNOME Shell desktop icons, based on the Desktop Icons NG
// extension (https://gitlab.com/rastersoft/desktop-icons-ng)
// Copyright (C) 2019-2025 Sergio Costas (rastersoft@gmail.com)
// Based on code original (C) Carlos Soriano
//
// This program is free software: you can redistribute it and/or modify
// it under the terms of the GNU General Public License as published by
// the Free Software Foundation, version 3 of the License.
//
// This program is distributed in the hope that it will be useful,
// but WITHOUT ANY WARRANTY; without even the implied warranty of
// MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
// GNU General Public License for more details.
//
// You should have received a copy of the GNU General Public License
// along with this program.  If not, see <http://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: GPL-3.0-only

import Gdk from 'gi://Gdk?version=4.0';
import Gio from 'gi://Gio';
import GioUnix from 'gi://GioUnix';
import GLib from 'gi://GLib';
import GObject from 'gi://GObject';
import Graphene from 'gi://Graphene';
import Gsk from 'gi://Gsk?version=4.0';
import Gtk from 'gi://Gtk?version=4.0';
import Pango from 'gi://Pango';

import {gettext as _} from 'gettext';

import {createLaunchContext} from './util.js';

const S_IXUSR = 0o100;
const S_IWOTH = 0o002;

const THUMBNAIL_PADDING = 4;
const LABEL_MARGIN = 2;

// The names are the ones that the Desktop Icons NG extension uses, so
// positions are kept when changing from one to the other.
const POSITION_ATTRIBUTE = 'metadata::nautilus-icon-position';
const DROP_POSITION_ATTRIBUTE = 'metadata::nautilus-drop-position';

/** The sizes of the icons, and of the grid cells that contain them */
export const IconSize = {
    tiny: {icon: 36, width: 70, height: 80},
    small: {icon: 48, width: 90, height: 90},
    standard: {icon: 64, width: 120, height: 106},
    large: {icon: 96, width: 130, height: 138},
};

export const FILE_ATTRIBUTES =
    'metadata::*,standard::*,access::*,time::modified,unix::mode';

function parsePosition(value) {
    const position = value?.split(',').map(Number) ?? [];
    return position.length >= 2 && position.every(Number.isFinite)
        ? position.slice(0, 2)
        : null;
}

/**
 * @param {Gio.File} file
 * @param {number[]?} position - where the icon is, or null to forget that
 */
export function storePosition(file, position) {
    const info = new Gio.FileInfo();
    info.set_attribute_string(POSITION_ATTRIBUTE, position?.join(',') ?? '');
    info.set_attribute_string(DROP_POSITION_ATTRIBUTE, '');
    try {
        file.set_attributes_from_info(info, Gio.FileQueryInfoFlags.NONE, null);
    } catch (e) {
        console.debug(`Failed to store the position of ${file.get_uri()}: ${e.message}`);
    }
}

export class IconItem extends Gtk.Box {
    static {
        GObject.registerClass({
            GTypeName: 'DesktopIconItem',
            CssName: 'desktop-icon',
        }, this);
    }

    constructor(manager, file, info, kind = null) {
        super({
            orientation: Gtk.Orientation.VERTICAL,
            accessible_role: Gtk.AccessibleRole.LIST_ITEM,
            css_classes: ['desktop-icon'],
        });

        this._manager = manager;
        this._cancellable = new Gio.Cancellable();
        this._iconCancellable = null;
        this._iconKey = null;
        this._selected = false;
        this._cursor = false;

        this.file = file;
        this.uri = file.get_uri();
        this.isHome = kind === 'home';
        this.isTrash = kind === 'trash';
        /** Whether this is not a file of the desktop folder */
        this.isSpecial = kind !== null;

        /** The window and the grid cell the icon is in */
        this.window = null;
        this.cell = null;

        this._image = new Gtk.Image({css_classes: ['icon']});
        this._emblem = new Gtk.Image({
            halign: Gtk.Align.END,
            valign: Gtk.Align.END,
            visible: false,
        });
        this._iconBin = new Gtk.Overlay({
            child: this._image,
            halign: Gtk.Align.CENTER,
            margin_top: LABEL_MARGIN,
        });
        this._iconBin.add_overlay(this._emblem);
        this.append(this._iconBin);

        this._label = new Gtk.Label({
            halign: Gtk.Align.CENTER,
            justify: Gtk.Justification.CENTER,
            yalign: 0,
            wrap: true,
            wrap_mode: Pango.WrapMode.WORD_CHAR,
            ellipsize: Pango.EllipsizeMode.END,
            lines: 2,
            margin_start: LABEL_MARGIN,
            margin_end: LABEL_MARGIN,
            margin_bottom: LABEL_MARGIN,
        });
        this.append(this._label);

        this.setInfo(info);
        this.position = parsePosition(this.isTrash
            ? manager.settings.get_string('trash-position')
            : info.get_attribute_as_string(POSITION_ATTRIBUTE));
        this.dropPosition = parsePosition(info.get_attribute_as_string(DROP_POSITION_ATTRIBUTE));
        if (this.dropPosition)
            this.selected = true;
    }

    destroyItem() {
        this._cancellable.cancel();
        this._iconCancellable?.cancel();
        this.window?.removeItem(this);
    }

    setInfo(info) {
        this._info = info;

        this.fileName = info.get_name();
        this.contentType = info.get_content_type() ?? 'application/octet-stream';
        this.isDirectory = info.get_file_type() === Gio.FileType.DIRECTORY;
        // The trash doesn't have all attributes
        this.size = info.get_attribute_uint64('standard::size');
        this.modifiedTime = info.get_attribute_uint64('time::modified');
        this.canExecute = info.get_attribute_boolean('access::can-execute');
        this._mode = info.get_attribute_uint32('unix::mode');
        this._isSymlink = info.get_attribute_boolean('standard::is-symlink');
        // The type is the one of the target, unless there is none
        this.isBrokenLink = info.get_file_type() === Gio.FileType.SYMBOLIC_LINK;

        this._isDesktopFile = this.contentType === 'application/x-desktop';
        this.appInfo = this._isDesktopFile && !this.isSpecial
            ? this._loadAppInfo()
            : null;

        this._updateName();
        this.updateIcon();
    }

    _loadAppInfo() {
        try {
            return GioUnix.DesktopAppInfo.new_from_filename(this.file.get_path());
        } catch {
            // Throws when the program isn't installed
            return null;
        }
    }

    get writableByOthers() {
        return (this._mode & S_IWOTH) !== 0;
    }

    /** Whether the file may start a program */
    get trusted() {
        return this.appInfo !== null && this.canExecute &&
            this._info.get_attribute_as_string('metadata::trusted') === 'true' &&
            !this.writableByOthers && !this._manager.writableByOthers;
    }

    get canRename() {
        return !this.isSpecial && !this.trusted;
    }

    get displayName() {
        if (this.isHome)
            return _('Home');
        if (this.isTrash)
            return _('Trash');
        return this.trusted
            ? this.appInfo.get_name()
            : this._info.get_display_name();
    }

    _updateName() {
        const name = this.displayName;
        // Allow long names to be broken at punctuation as well
        this._label.label = name.replace(/([.,\-_@:])(?=[^\s.,\-_@:]{4})/g, '$1\u200b');
        this.tooltip_text = name;
        this.update_property([Gtk.AccessibleProperty.LABEL], [name]);
    }

    get selected() {
        return this._selected;
    }

    set selected(selected) {
        if (this._selected === selected)
            return;

        this._selected = selected;
        if (selected)
            this.add_css_class('selected');
        else
            this.remove_css_class('selected');
        // This state has three values, so it is not a boolean
        this.update_state([Gtk.AccessibleState.SELECTED], [Number(selected)]);
    }

    /** Whether the icon is the current one for keyboard navigation */
    get cursor() {
        return this._cursor;
    }

    set cursor(cursor) {
        this._cursor = cursor;
        if (cursor)
            this.add_css_class('cursor');
        else
            this.remove_css_class('cursor');
    }

    savePosition(position) {
        this.position = position;
        this.dropPosition = null;
        // The trash can't have metadata
        if (this.isTrash)
            this._manager.settings.set_string('trash-position', position.join(','));
        else
            storePosition(this.file, position);
    }

    // Icons don't react to clicks in the whole of their cell
    containsPoint(x, y) {
        return [this._iconBin, this._label].some(widget => {
            const [success, rect] = widget.compute_bounds(this);
            return success &&
                x >= rect.get_x() && x < rect.get_x() + rect.get_width() &&
                y >= rect.get_y() && y < rect.get_y() + rect.get_height();
        });
    }

    intersects(rect) {
        const grid = this.get_parent();
        return [this._iconBin, this._label].some(widget => {
            const [success, bounds] = widget.compute_bounds(grid);
            return success && bounds.intersection(rect)[0];
        });
    }

    updateIcon(force = false) {
        const size = this._manager.iconSize;
        const customIcon = this._info.get_attribute_as_string('metadata::custom-icon') || null;

        // Don't load icons again on each change of any file on the desktop
        const key = [size.icon, customIcon, this.modifiedTime, this.size,
            this.contentType, this.trusted, this._isSymlink, this.isBrokenLink,
            this._manager.showThumbnails, this._manager.showLinkEmblem].join();
        if (key === this._iconKey && !force)
            return;
        this._iconKey = key;

        this._iconCancellable?.cancel();
        this._iconCancellable = new Gio.Cancellable();

        this._setThemedIcon();
        this._updateEmblem();
        this._loadPicture(customIcon, this._iconCancellable).catch(e => {
            if (!e.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED))
                console.debug(`Failed to load a picture for ${this.uri}: ${e.message}`);
        });
    }

    _setThemedIcon() {
        let icon = this.isBrokenLink ? null : this.appInfo?.get_icon() ?? this._info.get_icon();
        const theme = Gtk.IconTheme.get_for_display(this.get_display());
        if (!icon || (icon instanceof Gio.ThemedIcon && !theme.has_gicon(icon)))
            icon = new Gio.ThemedIcon({name: 'text-x-generic'});

        this._image.set_from_gicon(icon);
        this._image.pixel_size = this._manager.iconSize.icon;
        this._iconBin.child = this._image;
    }

    _updateEmblem() {
        const untrusted = this._isDesktopFile && !this.isSpecial && !this.trusted;
        if (untrusted)
            this.add_css_class('untrusted');
        else
            this.remove_css_class('untrusted');

        let name = null;
        if (untrusted || this.isBrokenLink)
            name = 'emblem-unreadable';
        else if (this._isSymlink && this._manager.showLinkEmblem)
            name = 'emblem-symbolic-link';

        this._emblem.visible = name !== null;
        this._emblem.icon_name = name;
        this._emblem.pixel_size = Math.floor(this._manager.iconSize.icon / 3);
    }

    async _loadPicture(customIcon, cancellable) {
        let picture = null;
        if (customIcon) {
            picture = Gio.File.new_for_uri(customIcon);
        } else if (this._manager.showThumbnails && !this.isDirectory && !this.isBrokenLink) {
            const path = await this._manager.thumbnailLoader.getThumbnail(
                this.uri, this.contentType, this.modifiedTime, cancellable);
            if (path)
                picture = Gio.File.new_for_path(path);
        }
        if (!picture)
            return;

        const [contents] = await picture.load_bytes_async(cancellable);
        if (cancellable.is_cancelled())
            return;

        const texture = Gdk.Texture.new_from_bytes(contents);
        const {icon, width} = this._manager.iconSize;
        const scale = Math.min(
            (width - 2 * THUMBNAIL_PADDING) / texture.width,
            (icon - 2 * THUMBNAIL_PADDING) / texture.height);
        const pictureWidth = Math.max(1, Math.floor(texture.width * scale));
        const pictureHeight = Math.max(1, Math.floor(texture.height * scale));

        // Pictures are as high as icons, but they can be wider
        const snapshot = new Gtk.Snapshot();
        snapshot.append_scaled_texture(texture, Gsk.ScalingFilter.TRILINEAR,
            new Graphene.Rect().init(0, Math.floor((icon - pictureHeight) / 2),
                pictureWidth, pictureHeight));
        this._iconBin.child = new Gtk.Picture({
            css_classes: ['icon'],
            paintable: snapshot.to_paintable(new Graphene.Size({width: pictureWidth, height: icon})),
        });
    }

    /**
     * @param {number} time - the time of the event that caused this
     * @param {string[]} uris - files to open with a program
     */
    open(time, uris = []) {
        if (this.isBrokenLink) {
            this._manager.showError(_('Broken Link'),
                _('This file can not be opened because it is a broken link.'));
            return;
        }

        const context = createLaunchContext(time);

        if (this._isDesktopFile && !this.isSpecial) {
            this._launch(context, uris);
            return;
        }

        Gio.AppInfo.launch_default_for_uri_async(this.uri, context, null, (o, res) => {
            try {
                Gio.AppInfo.launch_default_for_uri_finish(res);
            } catch (e) {
                this._manager.showError(_('Can’t open the file'), e.message);
            }
        });
    }

    _launch(context, uris) {
        if (this.trusted) {
            try {
                this.appInfo.launch_uris(uris, context);
            } catch (e) {
                this._manager.showError(_('Can’t open the file'), e.message);
            }
        } else if (!this.appInfo) {
            this._manager.showError(_('Broken Desktop File'),
                _('This .desktop file has errors or points to a program that is not installed.'));
        } else if (this.writableByOthers || this._manager.writableByOthers) {
            this._manager.showError(_('Invalid Permissions on Desktop File'),
                _('This .desktop file can not be launched because other users can change it.'));
        } else {
            this._manager.showError(_('Untrusted Desktop File'),
                _('This .desktop file is not trusted. To enable launching, right-click it and choose “Allow Launching”.'));
        }
    }

    async setLaunchingAllowed(allowed) {
        const info = new Gio.FileInfo();
        info.set_attribute_string('metadata::trusted', allowed ? 'true' : 'false');
        // The executable bit is never removed, as it's unknown who set it
        if (allowed && !this.canExecute)
            info.set_attribute_uint32('unix::mode', this._mode | S_IXUSR);

        await this.file.set_attributes_async(info,
            Gio.FileQueryInfoFlags.NONE, GLib.PRIORITY_DEFAULT, null);
        await this.reload();
    }

    async reload() {
        this.setInfo(await this.file.query_info_async(FILE_ATTRIBUTES,
            Gio.FileQueryInfoFlags.NONE, GLib.PRIORITY_DEFAULT, this._cancellable));
    }
}
