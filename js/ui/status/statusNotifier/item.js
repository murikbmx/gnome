// Adapted from the AppIndicator and KStatusNotifierItem Support extension
// (https://github.com/ubuntu/gnome-shell-extension-appindicator)
// SPDX-License-Identifier: GPL-2.0-or-later

import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

import {loadInterfaceXML} from '../../../misc/fileUtils.js';
import * as Signals from '../../../misc/signals.js';

const UPDATE_DELAY = 30; // ms
const RETRY_DELAY = 1; // seconds
const MAX_RETRIES = 3;
const ALIVE_CHECK_DELAY = 10; // seconds

const itemInfo = Gio.DBusInterfaceInfo.new_for_xml(
    loadInterfaceXML('org.kde.StatusNotifierItem'));

export const Status = Object.freeze({
    PASSIVE: 'Passive',
    ACTIVE: 'Active',
    NEEDS_ATTENTION: 'NeedsAttention',
});

/**
 * @param {Error} e
 * @returns {boolean} whether the error only tells that a call was cancelled
 */
export function isCancelled(e) {
    return e instanceof GLib.Error &&
        e.matches(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED);
}

/**
 * @param {Error} e
 * @returns {boolean} whether the error tells that the remote object is gone
 */
function isGone(e) {
    return e instanceof GLib.Error && [
        Gio.DBusError.NAME_HAS_NO_OWNER,
        Gio.DBusError.SERVICE_UNKNOWN,
        Gio.DBusError.UNKNOWN_OBJECT,
        Gio.DBusError.UNKNOWN_INTERFACE,
        Gio.DBusError.UNKNOWN_METHOD,
        Gio.DBusError.UNKNOWN_PROPERTY,
    ].some(code => e.matches(Gio.DBusError, code));
}

/**
 * The state of one StatusNotifierItem of an application.
 *
 * Signals:
 *  - ready: the item can be shown
 *  - icon-changed, label-changed, menu-changed, status-changed, title-changed
 *  - destroy: the item is gone
 */
export class StatusNotifierItem extends Signals.EventEmitter {
    constructor(service, busName, objectPath) {
        super();

        this.service = service;
        this.busName = busName;
        this.objectPath = objectPath;
        this.supportsActivation = undefined;

        this._ready = false;
        this._destroyed = false;
        this._cancellable = new Gio.Cancellable();
        this._pendingProperties = new Set();
        this._updateId = 0;
        this._retryId = 0;
        this._retries = 0;
        this._aliveCheckId = 0;

        this._proxy = new Gio.DBusProxy({
            g_connection: Gio.DBus.session,
            g_name: busName,
            g_object_path: objectPath,
            g_interface_name: itemInfo.name,
            g_interface_info: itemInfo,
            g_flags: Gio.DBusProxyFlags.DO_NOT_AUTO_START |
                Gio.DBusProxyFlags.GET_INVALIDATED_PROPERTIES,
        });
        this._proxy.connectObject(
            'g-signal', (proxy, sender, name, params) => this._onSignal(name, params),
            'g-properties-changed', (proxy, changed, invalidated) => {
                this._propertiesChanged(
                    [...Object.keys(changed.deepUnpack()), ...invalidated]);
            }, this);

        this._init().catch(e => {
            if (isCancelled(e))
                return;
            console.warn(`Failed to set up the tray icon of ${this.busName}: ${e.message}`);
            this.destroy();
        });
    }

    async _init() {
        await this._proxy.init_async(GLib.PRIORITY_DEFAULT, this._cancellable);
        this._checkReady();
        this._checkActivationSupport();
    }

    _get(name) {
        return this._proxy.get_cached_property(name);
    }

    _getString(name) {
        const value = this._get(name);
        return ['s', 'o'].includes(value?.get_type_string())
            ? value.get_string()[0] : '';
    }

    get ready() {
        return this._ready;
    }

    get id() {
        return this._getString('Id');
    }

    get status() {
        return this._getString('Status') || Status.PASSIVE;
    }

    get label() {
        return this._getString('XAyatanaLabel');
    }

    get title() {
        return this._getString('Title');
    }

    get accessibleName() {
        const description = this.status === Status.NEEDS_ATTENTION
            ? this._getString('AttentionAccessibleDesc')
            : this._getString('IconAccessibleDesc');
        return description || this.label || this.title || this.id;
    }

    // The tooltip as {title, text}, the text can contain simple markup
    get toolTip() {
        const value = this._get('ToolTip');
        if (value?.get_type_string() !== '(sa(iiay)ss)')
            return {title: '', text: ''};

        return {
            title: value.get_child_value(2).get_string()[0],
            text: value.get_child_value(3).get_string()[0],
        };
    }

    get menuPath() {
        const path = this._getString('Menu');
        return ['', '/', '/NO_DBUSMENU'].includes(path) ? null : path;
    }

    // Whether the item has nothing but a menu
    get isMenu() {
        const value = this._get('ItemIsMenu');
        return value?.get_type_string() === 'b' && value.get_boolean();
    }

    get icon() {
        const attention = this._getIcon('Attention');
        return this.status === Status.NEEDS_ATTENTION && attention
            ? attention : this._getIcon('');
    }

    get overlayIcon() {
        return this._getIcon('Overlay');
    }

    _getIcon(prefix) {
        const name = this._getString(`${prefix}IconName`);
        let pixmaps = this._get(`${prefix}IconPixmap`);
        if (pixmaps?.get_type_string() !== 'a(iiay)' || pixmaps.n_children() === 0)
            pixmaps = null;

        if (!name && !pixmaps)
            return null;
        return {name, pixmaps, themePath: this._getString('IconThemePath')};
    }

    // Loads everything again, for example when the item was registered twice
    refresh() {
        this._refreshAll().catch(e => {
            if (!isCancelled(e))
                console.debug(`Failed to refresh ${this.busName}: ${e.message}`);
        });
    }

    async _refreshAll() {
        const result = await this._proxy.g_connection.call(
            this.busName, this.objectPath,
            'org.freedesktop.DBus.Properties', 'GetAll',
            new GLib.Variant('(s)', [itemInfo.name]),
            new GLib.VariantType('(a{sv})'),
            Gio.DBusCallFlags.NO_AUTO_START, -1, this._cancellable);
        const [properties] = result.deepUnpack();

        for (const [name, value] of Object.entries(properties))
            this._proxy.set_cached_property(name, value);
        this._propertiesChanged(Object.keys(properties));
    }

    async _refreshProperties(names) {
        await Promise.all(names.map(async name => {
            let value = null;
            try {
                const result = await this._proxy.g_connection.call(
                    this.busName, this.objectPath,
                    'org.freedesktop.DBus.Properties', 'Get',
                    new GLib.Variant('(ss)', [itemInfo.name, name]),
                    new GLib.VariantType('(v)'),
                    Gio.DBusCallFlags.NO_AUTO_START, -1, this._cancellable);
                value = result.get_child_value(0).get_variant();
            } catch (e) {
                if (isCancelled(e))
                    throw e;
                // Items don't need to have all the properties
            }
            this._proxy.set_cached_property(name, value);
        }));
        this._propertiesChanged(names);
    }

    _onSignal(name, params) {
        // The signals that are part of the specification have no arguments,
        // except for NewStatus. Others may have the new value in there.
        const setString = property => {
            if (!params.n_children() ||
                params.get_child_value(0).get_type_string() !== 's')
                return false;
            this._proxy.set_cached_property(property, params.get_child_value(0));
            this._propertiesChanged([property]);
            return true;
        };

        switch (name) {
        case 'NewStatus':
            if (!setString('Status'))
                this._queueRefresh('Status');
            break;
        case 'NewIconThemePath':
            if (!setString('IconThemePath'))
                this._queueRefresh('IconThemePath');
            break;
        case 'XAyatanaNewLabel':
            if (!setString('XAyatanaLabel'))
                this._queueRefresh('XAyatanaLabel');
            break;
        case 'NewTitle':
        case 'NewToolTip':
        case 'NewMenu':
            this._queueRefresh(name.slice('New'.length));
            break;
        case 'NewIcon':
        case 'NewAttentionIcon':
        case 'NewOverlayIcon': {
            const icon = name.slice('New'.length);
            this._queueRefresh('IconThemePath', `${icon}Name`, `${icon}Pixmap`);
            const description = icon === 'Icon'
                ? 'IconAccessibleDesc'
                : `${icon.slice(0, -'Icon'.length)}AccessibleDesc`;
            if (this._get(description))
                this._queueRefresh(description);
            break;
        }
        }
    }

    // Some applications change their icon all the time, group the updates
    _queueRefresh(...names) {
        names.forEach(name => this._pendingProperties.add(name));
        if (this._updateId)
            return;

        this._updateId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, UPDATE_DELAY, () => {
            this._updateId = 0;
            const properties = [...this._pendingProperties];
            this._pendingProperties.clear();
            this._refreshProperties(properties).catch(e => {
                if (!isCancelled(e))
                    logError(e, `Failed to refresh ${this.busName}`);
            });
            return GLib.SOURCE_REMOVE;
        });
        GLib.Source.set_name_by_id(this._updateId, '[gnome-shell] StatusNotifierItem update');
    }

    _propertiesChanged(names) {
        if (this._destroyed)
            return;

        const signals = new Set();
        for (const name of names) {
            if (name.includes('Icon'))
                signals.add('icon-changed');
            if (name === 'Status')
                signals.add('status-changed').add('icon-changed');
            if (name === 'Menu')
                signals.add('menu-changed');
            if (name === 'XAyatanaLabel')
                signals.add('label-changed');
            if (['Title', 'ToolTip', 'Id', 'XAyatanaLabel'].includes(name) ||
                name.endsWith('AccessibleDesc'))
                signals.add('title-changed');
        }

        this._checkReady();
        signals.forEach(signal => this.emit(signal));

        if (signals.has('status-changed'))
            this._checkAlive();
    }

    _checkReady() {
        if (!this._ready && this.id) {
            this._ready = true;
            this.emit('ready');
        }

        // Some applications register the item before they have set it up
        if ((this.id && this._get('Menu')) || this._retryId ||
            this._retries >= MAX_RETRIES)
            return;

        this._retries++;
        this._retryId = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, RETRY_DELAY, () => {
            this._retryId = 0;
            this._refreshAll().catch(e => {
                if (isCancelled(e))
                    return;
                if (this._retries < MAX_RETRIES)
                    this._checkReady();
                else if (!this._ready)
                    this.destroy();
            });
            return GLib.SOURCE_REMOVE;
        });
        GLib.Source.set_name_by_id(this._retryId, '[gnome-shell] StatusNotifierItem retry');
    }

    // Electron removes the object of a hidden item without leaving the bus
    _checkAlive() {
        if (this.status !== Status.PASSIVE) {
            if (this._aliveCheckId)
                GLib.source_remove(this._aliveCheckId);
            this._aliveCheckId = 0;
            return;
        }

        if (this._aliveCheckId)
            return;

        this._aliveCheckId = GLib.timeout_add_seconds(GLib.PRIORITY_LOW, ALIVE_CHECK_DELAY, () => {
            this._aliveCheckId = 0;
            this._checkObject();
            return GLib.SOURCE_REMOVE;
        });
        GLib.Source.set_name_by_id(this._aliveCheckId, '[gnome-shell] StatusNotifierItem alive check');
    }

    async _checkObject() {
        try {
            await this._proxy.g_connection.call(
                this.busName, this.objectPath,
                'org.freedesktop.DBus.Properties', 'Get',
                new GLib.Variant('(ss)', [itemInfo.name, 'Status']), null,
                Gio.DBusCallFlags.NO_AUTO_START, -1, this._cancellable);
        } catch (e) {
            if (isGone(e))
                this.destroy();
        }
    }

    async _checkActivationSupport() {
        try {
            const result = await this._proxy.g_connection.call(
                this.busName, this.objectPath,
                'org.freedesktop.DBus.Introspectable', 'Introspect', null,
                new GLib.VariantType('(s)'),
                Gio.DBusCallFlags.NO_AUTO_START, -1, this._cancellable);
            const [xml] = result.deepUnpack();
            const info = Gio.DBusNodeInfo.new_for_xml(xml).lookup_interface(itemInfo.name);
            if (info)
                this.supportsActivation = !!info.lookup_method('Activate');
        } catch (e) {
            if (!isCancelled(e))
                console.debug(`Failed to introspect ${this.busName}: ${e.message}`);
        }
    }

    // Lets the application raise its windows
    async provideActivationToken(timestamp) {
        if (this._noActivationToken)
            return;

        const context = global.create_app_launch_context(timestamp, -1);
        const token = context.get_startup_notify_id(null, []);
        if (!token)
            return;

        try {
            await this._proxy.ProvideXdgActivationTokenAsync(token, this._cancellable);
        } catch (e) {
            context.launch_failed(token);
            this._noActivationToken = e instanceof GLib.Error &&
                e.matches(Gio.DBusError, Gio.DBusError.UNKNOWN_METHOD);
        }
    }

    async activate(x, y, timestamp) {
        await this.provideActivationToken(timestamp);
        try {
            await this._proxy.ActivateAsync(x, y, this._cancellable);
        } catch (e) {
            this._callFailed('activate', e);
            if (e instanceof GLib.Error &&
                e.matches(Gio.DBusError, Gio.DBusError.UNKNOWN_METHOD))
                this.supportsActivation = false;
        }
    }

    async secondaryActivate(x, y, timestamp) {
        await this.provideActivationToken(timestamp);
        try {
            await this._proxy.XAyatanaSecondaryActivateAsync(timestamp, this._cancellable);
        } catch (e) {
            if (isCancelled(e))
                return;
            try {
                await this._proxy.SecondaryActivateAsync(x, y, this._cancellable);
            } catch (e2) {
                this._callFailed('do the secondary action of', e2);
            }
        }
    }

    async contextMenu(x, y, timestamp) {
        await this.provideActivationToken(timestamp);
        try {
            await this._proxy.ContextMenuAsync(x, y, this._cancellable);
        } catch (e) {
            this._callFailed('open the menu of', e);
        }
    }

    async scroll(delta, orientation) {
        try {
            await this._proxy.ScrollAsync(delta, orientation, this._cancellable);
        } catch (e) {
            this._callFailed('scroll', e);
        }
    }

    _callFailed(action, e) {
        if (!isCancelled(e))
            console.debug(`Failed to ${action} the tray icon ${this.id}: ${e.message}`);
    }

    destroy() {
        if (this._destroyed)
            return;
        this._destroyed = true;

        for (const id of [this._updateId, this._retryId, this._aliveCheckId]) {
            if (id)
                GLib.source_remove(id);
        }
        this._updateId = this._retryId = this._aliveCheckId = 0;

        this._proxy.disconnectObject(this);
        this._cancellable.cancel();
        this.emit('destroy');
    }
}
