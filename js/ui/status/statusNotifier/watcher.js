// Adapted from the AppIndicator and KStatusNotifierItem Support extension
// (https://github.com/ubuntu/gnome-shell-extension-appindicator)
// SPDX-License-Identifier: GPL-2.0-or-later

import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

import {loadInterfaceXML} from '../../../misc/fileUtils.js';
import * as Signals from '../../../misc/signals.js';
import {isCancelled, StatusNotifierItem} from './item.js';

const WATCHER_BUS_NAME = 'org.kde.StatusNotifierWatcher';
const WATCHER_OBJECT_PATH = '/StatusNotifierWatcher';
const DEFAULT_ITEM_OBJECT_PATH = '/StatusNotifierItem';

// Applications can lose their name for a moment
const NAME_LOST_DELAY = 500; // ms

const WatcherInterface = loadInterfaceXML('org.kde.StatusNotifierWatcher');

/**
 * Implements the service where applications register their tray icons.
 *
 * Signals:
 *  - item-added: an application has registered a StatusNotifierItem
 */
export class StatusNotifierWatcher extends Signals.EventEmitter {
    constructor() {
        super();

        this._items = new Map();
        this._cancellable = new Gio.Cancellable();
        this._acquired = false;
        this._warned = false;

        this._dbusImpl = Gio.DBusExportedObject.wrapJSObject(WatcherInterface, this);
        this._dbusImpl.export(Gio.DBus.session, WATCHER_OBJECT_PATH);

        this._nameId = Gio.DBus.session.own_name(WATCHER_BUS_NAME,
            Gio.BusNameOwnerFlags.NONE,
            () => {
                this._acquired = true;
                this._dbusImpl.emit_signal('StatusNotifierHostRegistered', null);
            },
            () => {
                if (!this._acquired && !this._warned)
                    console.log(`${WATCHER_BUS_NAME} is already taken, applications can't show tray icons`);
                this._warned = true;
                this._acquired = false;
            });
    }

    get RegisteredStatusNotifierItems() {
        return [...this._items.values()].map(({item}) => item.service);
    }

    get IsStatusNotifierHostRegistered() {
        return true;
    }

    get ProtocolVersion() {
        return 0;
    }

    RegisterStatusNotifierHostAsync(params, invocation) {
        invocation.return_error_literal(Gio.DBusError, Gio.DBusError.NOT_SUPPORTED,
            'Registering additional notification hosts is not supported');
    }

    async RegisterStatusNotifierItemAsync(params, invocation) {
        const [service] = params;

        try {
            const {busName, objectPath} =
                await this._parseService(service, invocation.get_sender());
            this._register(
                service.startsWith('/') ? `${busName}${service}` : service,
                busName, objectPath);
            invocation.return_value(null);
        } catch (e) {
            if (!isCancelled(e))
                console.warn(`Failed to register the tray icon '${service}': ${e.message}`);
            invocation.return_error_literal(Gio.DBusError, Gio.DBusError.INVALID_ARGS,
                `Failed to register the item '${service}'`);
        }
    }

    // KDE applications register a bus name, Ayatana ones an object path,
    // and some Electron versions both in one string
    async _parseService(service, sender) {
        const pathIndex = service.indexOf('/');
        const name = pathIndex < 0 ? service : service.slice(0, pathIndex);
        const objectPath = pathIndex < 0
            ? DEFAULT_ITEM_OBJECT_PATH : service.slice(pathIndex);

        if (!GLib.Variant.is_object_path(objectPath))
            throw new Error('Invalid object path');

        if (name === '')
            return {busName: sender, objectPath};

        if (!Gio.dbus_is_name(name))
            throw new Error('Invalid bus name');

        // Electron needs to be called by the name it has registered
        if (name.startsWith(':') || name.startsWith('org.freedesktop.StatusNotifierItem-'))
            return {busName: name, objectPath};

        const result = await Gio.DBus.session.call(
            'org.freedesktop.DBus', '/org/freedesktop/DBus', 'org.freedesktop.DBus',
            'GetNameOwner', new GLib.Variant('(s)', [name]),
            new GLib.VariantType('(s)'), Gio.DBusCallFlags.NONE, -1, this._cancellable);
        return {busName: result.deepUnpack()[0], objectPath};
    }

    _register(service, busName, objectPath) {
        const key = `${busName}${objectPath}`;
        const existing = this._items.get(key);
        if (existing) {
            existing.item.refresh();
            return;
        }

        const item = new StatusNotifierItem(service, busName, objectPath);
        const entry = {item, watchId: 0, timeoutId: 0};
        this._items.set(key, entry);

        entry.watchId = Gio.DBus.session.watch_name(busName,
            Gio.BusNameWatcherFlags.NONE,
            () => {
                if (!entry.timeoutId)
                    return;
                GLib.source_remove(entry.timeoutId);
                entry.timeoutId = 0;
                item.refresh();
            },
            () => {
                if (busName.startsWith(':')) {
                    item.destroy();
                    return;
                }
                if (entry.timeoutId)
                    return;
                entry.timeoutId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, NAME_LOST_DELAY, () => {
                    entry.timeoutId = 0;
                    item.destroy();
                    return GLib.SOURCE_REMOVE;
                });
                GLib.Source.set_name_by_id(entry.timeoutId, '[gnome-shell] StatusNotifierWatcher name lost');
            });

        item.connect('destroy', () => {
            Gio.DBus.session.unwatch_name(entry.watchId);
            if (entry.timeoutId)
                GLib.source_remove(entry.timeoutId);
            entry.timeoutId = 0;

            this._items.delete(key);
            this._emitChanged('StatusNotifierItemUnregistered', service);
        });

        this.emit('item-added', item);
        this._emitChanged('StatusNotifierItemRegistered', service);
    }

    _emitChanged(signal, service) {
        this._dbusImpl.emit_signal(signal, new GLib.Variant('(s)', [service]));
        this._dbusImpl.emit_property_changed('RegisteredStatusNotifierItems',
            new GLib.Variant('as', this.RegisteredStatusNotifierItems));
    }

    destroy() {
        this._cancellable.cancel();
        [...this._items.values()].forEach(({item}) => item.destroy());
        Gio.DBus.session.unown_name(this._nameId);
        this._dbusImpl.unexport();
    }
}
