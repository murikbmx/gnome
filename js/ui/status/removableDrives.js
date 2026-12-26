// SPDX-License-Identifier: GPL-2.0-or-later

import Gio from 'gi://Gio';
import GObject from 'gi://GObject';
import St from 'gi://St';

import * as Main from '../main.js';
import * as PanelMenu from '../panelMenu.js';
import * as PopupMenu from '../popupMenu.js';
import {ShellMountOperation} from '../shellMountOperation.js';

Gio._promisify(Gio.Drive.prototype, 'eject_with_operation');
Gio._promisify(Gio.Drive.prototype, 'stop');
Gio._promisify(Gio.Mount.prototype, 'unmount_with_operation');

/**
 * @param {Gio.Drive} drive
 * @returns {Gio.Mount[]}
 */
function getMounts(drive) {
    return drive.get_volumes().map(v => v.get_mount()).filter(m => m);
}

/**
 * @param {Gio.Drive} drive
 * @returns {boolean} whether the drive is worth showing in the menu
 */
function isEjectable(drive) {
    return drive.is_removable() && drive.has_media() && drive.has_volumes() &&
        (drive.can_stop() || drive.can_eject() || getMounts(drive).length > 0);
}

/**
 * @param {string} title
 * @param {Error} error
 */
function notifyError(title, error) {
    // The user already knows about these ones
    if (error.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.FAILED_HANDLED) ||
        error.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED))
        return;

    Main.notifyError(title, error.message);
}

export const RemovableDrivesIndicator = GObject.registerClass(
class RemovableDrivesIndicator extends PanelMenu.Button {
    constructor() {
        super(0.5, _('Removable Drives'));

        this.add_style_class_name('removable-drives');
        this.add_child(new St.Icon({
            icon_name: 'media-removable-symbolic',
            style_class: 'system-status-icon',
        }));

        this._ejecting = new Set();

        this._monitor = Gio.VolumeMonitor.get();
        for (const signal of [
            'drive-connected', 'drive-disconnected', 'drive-changed',
            'volume-added', 'volume-removed', 'volume-changed',
            'mount-added', 'mount-removed', 'mount-changed',
        ])
            this._monitor.connectObject(signal, () => this._sync(), this);

        this._sync();
    }

    _onDestroy() {
        this._destroyed = true;
        this._monitor.disconnectObject(this);
        super._onDestroy();
    }

    _sync() {
        if (this._destroyed)
            return;

        const drives = this._monitor.get_connected_drives().filter(isEjectable);

        this.menu.removeAll();
        drives.forEach((drive, i) => {
            if (i > 0)
                this.menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());
            this._addDrive(drive);
        });

        this.visible = drives.length > 0;
        if (!this.visible)
            this.menu.close();
    }

    _addDrive(drive) {
        const ejecting = this._ejecting.has(drive);
        const volumes = drive.get_volumes();

        for (const volume of volumes) {
            const item = this.menu.addAction(volume.get_name(),
                () => this._open(volume), volume.get_symbolic_icon());
            item.setSensitive(!ejecting);
        }

        const name = volumes.length === 1 ? volumes[0].get_name() : drive.get_name();
        const title = ejecting
            /* Translators: %s is the name of a removable drive */
            ? _('Ejecting “%s”…').format(name)
            /* Translators: %s is the name of a removable drive */
            : _('Eject “%s”').format(name);
        const ejectItem = this.menu.addAction(title,
            () => this._eject(drive, name), 'media-eject-symbolic');
        ejectItem.setSensitive(!ejecting);
    }

    _open(volume) {
        const mount = volume.get_mount();
        if (mount) {
            this._openMount(mount);
            return;
        }

        const operation = new ShellMountOperation(volume);
        volume.mount(Gio.MountMountFlags.NONE, operation.mountOp, null, (o, res) => {
            try {
                volume.mount_finish(res);
                this._openMount(volume.get_mount());
            } catch (e) {
                notifyError(_('Unable to open “%s”').format(volume.get_name()), e);
            } finally {
                operation.close();
            }
        });
    }

    _openMount(mount) {
        try {
            Gio.app_info_launch_default_for_uri(
                mount.get_default_location().get_uri(),
                global.create_app_launch_context(0, -1));
        } catch (e) {
            notifyError(_('Unable to open “%s”').format(mount.get_name()), e);
        }
    }

    async _eject(drive, name) {
        if (this._ejecting.has(drive))
            return;

        this._ejecting.add(drive);
        this._sync();

        // Asks what to do when files are in use, and tells when the drive
        // can be unplugged
        const operation = new ShellMountOperation(drive.get_volumes()[0]);
        const {mountOp} = operation;
        const flags = Gio.MountUnmountFlags.NONE;

        try {
            if (drive.can_stop()) {
                await drive.stop(flags, mountOp, null);
            } else if (drive.can_eject()) {
                await drive.eject_with_operation(flags, mountOp, null);
            } else {
                // Drives that were plugged in before the system started
                for (const mount of getMounts(drive))
                    // eslint-disable-next-line no-await-in-loop
                    await mount.unmount_with_operation(flags, mountOp, null);
            }
        } catch (e) {
            notifyError(_('Unable to eject “%s”').format(name), e);
        } finally {
            operation.close();
            this._ejecting.delete(drive);
            this._sync();
        }
    }
});
