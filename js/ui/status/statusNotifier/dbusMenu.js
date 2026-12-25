// Adapted from the AppIndicator and KStatusNotifierItem Support extension
// (https://github.com/ubuntu/gnome-shell-extension-appindicator)
// SPDX-License-Identifier: GPL-2.0-or-later

import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import St from 'gi://St';

import {loadInterfaceXML} from '../../../misc/fileUtils.js';
import * as BoxPointer from '../../boxpointer.js';
import * as Main from '../../main.js';
import * as PopupMenu from '../../popupMenu.js';
import {isCancelled} from './item.js';

const UPDATE_DELAY = 30; // ms

const menuInfo = Gio.DBusInterfaceInfo.new_for_xml(
    loadInterfaceXML('com.canonical.dbusmenu'));

const Kind = Object.freeze({
    ITEM: 0,
    SEPARATOR: 1,
    SUBMENU: 2,
});

// A panel menu that is not opened by its source actor, which has
// another menu already
class TrayItemMenu extends PopupMenu.PopupMenu {
    constructor(sourceActor) {
        super(null, 0.5, Main.layoutManager.panelSide);

        this.sourceActor = sourceActor;
        this.focusActor = sourceActor;

        this.actor.add_style_class_name('panel-menu');
        this.actor.add_style_class_name('tray-item-menu');
        this.enableBlur();
        Main.uiGroup.add_child(this.actor);
        this.actor.hide();
    }

    // Unlike in other menus, submenus can be nested
    _setOpenedSubMenu(submenu) {
        if (!submenu)
            return;

        const parents = new Set();
        for (let menu = submenu; menu; menu = menu._parent)
            parents.add(menu);

        let previous = this._openedSubMenu;
        this._openedSubMenu = submenu;
        while (previous && !parents.has(previous)) {
            previous.close(BoxPointer.PopupAnimation.FULL);
            previous = previous._parent;
        }
    }

    // Returns whether there was something to show
    open(animate) {
        this.setArrowSide(Main.layoutManager.panelSide);

        const workArea = Main.layoutManager.getWorkAreaForMonitor(
            Main.layoutManager.primaryIndex);
        const {scaleFactor} = St.ThemeContext.get_for_stage(global.stage);
        const margins = this.actor.margin_top + this.actor.margin_bottom;
        const maxHeight = Math.round((workArea.height - margins) / scaleFactor);
        this.actor.style = `max-height: ${maxHeight}px;`;

        super.open(animate);
        return this.isOpen;
    }

    destroy() {
        this.close();
        this.sourceActor = null;
        super.destroy();
    }
}

/**
 * Shows the menu that an application exports with the
 * com.canonical.dbusmenu interface.
 */
export class DBusMenuClient {
    constructor(item, sourceActor) {
        this._item = item;
        this._cancellable = new Gio.Cancellable();
        this._nodes = new Map();
        this._root = {id: 0, kind: Kind.SUBMENU, props: {}, children: []};
        this._loading = false;
        this._outdated = true;
        this._openWhenLoaded = false;
        this._updateId = 0;

        this.menu = new TrayItemMenu(sourceActor);
        this.menu.connect('open-state-changed',
            (menu, open) => this._onOpenStateChanged(this._root, open));

        this._proxy = new Gio.DBusProxy({
            g_connection: Gio.DBus.session,
            g_name: item.busName,
            g_object_path: item.menuPath,
            g_interface_name: menuInfo.name,
            g_interface_info: menuInfo,
            g_flags: Gio.DBusProxyFlags.DO_NOT_AUTO_START |
                Gio.DBusProxyFlags.DO_NOT_LOAD_PROPERTIES,
        });
        this._proxy.connectObject('g-signal',
            (proxy, sender, name, params) => this._onSignal(name, params), this);

        this._init().catch(e => this._handleError(e));
    }

    async _init() {
        await this._proxy.init_async(GLib.PRIORITY_DEFAULT, this._cancellable);
        // Some applications only fill the menu when it is about to be shown
        await this._aboutToShow(0);
        await this._load();
    }

    _handleError(e) {
        if (!isCancelled(e))
            console.debug(`Tray menu of ${this._item.busName}: ${e.message}`);
    }

    toggle() {
        if (this.menu.isOpen) {
            this.menu.close(BoxPointer.PopupAnimation.FULL);
        } else if (!this.menu.open(BoxPointer.PopupAnimation.FULL)) {
            // Still empty
            this._openWhenLoaded = true;
            this._aboutToShow(0)
                .then(() => this._load())
                .catch(e => this._handleError(e));
        }
    }

    _onSignal(name, params) {
        if (name === 'LayoutUpdated') {
            this._outdated = true;
            // Applications can change their menu all the time, only follow
            // the changes when somebody can see them
            if (this.menu.isOpen || this._root.children.length === 0)
                this._queueLoad();
        } else if (name === 'ItemsPropertiesUpdated' &&
            params.get_type_string() === '(a(ia{sv})a(ias))') {
            const [updated, removed] = params.deepUnpack();
            const nodes = new Set();

            for (const [id, props] of updated) {
                const node = this._nodes.get(id);
                if (node)
                    nodes.add(Object.assign(node, {props: {...node.props, ...props}}));
            }
            for (const [id, names] of removed) {
                const node = this._nodes.get(id);
                if (!node)
                    continue;
                names.forEach(prop => delete node.props[prop]);
                nodes.add(node);
            }

            for (const node of nodes) {
                if (this._getKind(node.props) === node.kind)
                    this._updateNode(node);
                else
                    this._queueLoad();
            }
        }
    }

    _queueLoad() {
        this._outdated = true;
        if (this._updateId)
            return;

        this._updateId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, UPDATE_DELAY, () => {
            this._updateId = 0;
            this._load().catch(e => this._handleError(e));
            return GLib.SOURCE_REMOVE;
        });
        GLib.Source.set_name_by_id(this._updateId, '[gnome-shell] DBusMenuClient update');
    }

    async _load() {
        if (this._loading) {
            this._outdated = true;
            return;
        }

        this._loading = true;
        try {
            do {
                this._outdated = false;
                // eslint-disable-next-line no-await-in-loop
                const [, layout] = await this._proxy.GetLayoutAsync(
                    0, -1, [], this._cancellable);
                const [, props, children] = layout;
                this._root.props = props;
                this._syncChildren(this._root, this.menu, children);
            } while (this._outdated && this.menu.isOpen);
        } finally {
            this._loading = false;
        }

        if (this._openWhenLoaded) {
            this._openWhenLoaded = false;
            this.menu.open(BoxPointer.PopupAnimation.FULL);
        }
    }

    // Lets the application update its menu before it is shown
    async _aboutToShow(id) {
        if (this._noAboutToShow)
            return;

        try {
            // Not all applications return the boolean they should
            const result = await this._proxy.g_connection.call(
                this._proxy.g_name, this._proxy.g_object_path, menuInfo.name,
                'AboutToShow', new GLib.Variant('(i)', [id]), null,
                Gio.DBusCallFlags.NO_AUTO_START, -1, this._cancellable);
            if (result.get_type_string() !== '(b)' || result.deepUnpack()[0])
                this._outdated = true;
        } catch (e) {
            if (isCancelled(e))
                throw e;
            this._noAboutToShow = e instanceof GLib.Error &&
                e.matches(Gio.DBusError, Gio.DBusError.UNKNOWN_METHOD);
        }
    }

    _sendEvent(id, event, timestamp = 0) {
        this._proxy.EventAsync(id, event, new GLib.Variant('i', 0),
            timestamp, this._cancellable).catch(e => this._handleError(e));
    }

    _onOpenStateChanged(node, open) {
        if (this._cancellable.is_cancelled())
            return;

        this._sendEvent(node.id, open ? 'opened' : 'closed');
        if (!open)
            return;

        this._aboutToShow(node.id).then(async () => {
            if (this._outdated)
                await this._load();
        }).catch(e => this._handleError(e));
    }

    _onActivate(node, event) {
        const timestamp = event?.get_time() ?? 0;
        this._item.provideActivationToken(timestamp).then(
            () => this._sendEvent(node.id, 'clicked', timestamp)).catch(logError);
    }

    _get(props, name, type) {
        const value = props[name];
        return value?.get_type_string() === type ? value.deepUnpack() : null;
    }

    _getKind(props) {
        if (this._get(props, 'children-display', 's') === 'submenu')
            return Kind.SUBMENU;
        if (this._get(props, 'type', 's') === 'separator')
            return Kind.SEPARATOR;
        return Kind.ITEM;
    }

    // Makes the items of the menu match the layout, reusing existing ones
    _syncChildren(parent, menu, layouts) {
        const wanted = new Map();
        for (const layout of layouts) {
            const [id, props, children] = layout.deepUnpack();
            wanted.set(id, {props, children});
        }

        parent.children = parent.children.filter(node => {
            if (wanted.has(node.id))
                return true;
            this._destroyNode(node);
            return false;
        });

        let position = 0;
        for (const [id, {props, children}] of wanted) {
            const kind = this._getKind(props);
            let node = parent.children[position];

            if (node?.id !== id || node.kind !== kind) {
                const oldPosition = parent.children.findIndex(n => n.id === id);
                if (oldPosition >= 0)
                    this._destroyNode(...parent.children.splice(oldPosition, 1));

                node = this._createNode(id, kind, props);
                menu.addMenuItem(node.item, position);
                parent.children.splice(position, 0, node);
            }

            node.props = props;
            this._updateNode(node);
            if (kind === Kind.SUBMENU)
                this._syncChildren(node, node.item.menu, children);
            position++;
        }
    }

    _createNode(id, kind, props) {
        const node = {id, kind, props, children: [], item: null, icon: null, iconData: null};

        switch (kind) {
        case Kind.SEPARATOR:
            node.item = new PopupMenu.PopupSeparatorMenuItem();
            // The menu shows separators between visible items by itself
            node.item.connect('notify::visible', () => {
                if (node.item.visible && !this._isVisible(node))
                    node.item.hide();
            });
            break;
        case Kind.SUBMENU:
            node.item = new PopupMenu.PopupSubMenuMenuItem('', true);
            node.icon = node.item.icon;
            node.item.menu.connect('open-state-changed',
                (menu, open) => this._onOpenStateChanged(node, open));
            break;
        default:
            node.item = new PopupMenu.PopupMenuItem('');
            node.item.label.x_expand = true;
            node.icon = new St.Icon({
                style_class: 'popup-menu-icon',
                x_align: Clutter.ActorAlign.END,
            });
            node.item.add_child(node.icon);
            node.item.connect('activate',
                (item, event) => this._onActivate(node, event));
        }

        this._nodes.set(id, node);
        return node;
    }

    _destroyNode(node) {
        node.children.forEach(child => this._destroyNode(child));
        node.children = [];
        if (this._nodes.get(node.id) === node)
            this._nodes.delete(node.id);
        node.item.destroy();
    }

    _isVisible(node) {
        return this._get(node.props, 'visible', 'b') ?? true;
    }

    _updateNode(node) {
        const {item, kind, props} = node;

        item.visible = this._isVisible(node);
        if (kind === Kind.SEPARATOR)
            return;

        // The first single underscore marks the access key
        let accessKey = false;
        const label = this._get(props, 'label', 's') ?? '';
        item.label.text = label.replace(/__|_/g, match => {
            if (match === '__' || accessKey)
                return '_';
            accessKey = true;
            return '';
        });

        item.setSensitive(this._get(props, 'enabled', 'b') ?? true);
        if (kind === Kind.SUBMENU && !item.visible)
            item.menu.close();

        const toggled = this._get(props, 'toggle-state', 'i') === 1;
        const toggleType = this._get(props, 'toggle-type', 's');
        if (toggled && toggleType === 'checkmark')
            item.setOrnament(PopupMenu.Ornament.CHECK);
        else if (toggled && toggleType === 'radio')
            item.setOrnament(PopupMenu.Ornament.DOT);
        else
            item.setOrnament(PopupMenu.Ornament.NONE);

        this._updateNodeIcon(node);
    }

    _updateNodeIcon(node) {
        const {icon, props} = node;
        const name = this._get(props, 'icon-name', 's');
        const data = props['icon-data'];

        if (name) {
            node.iconData = null;
            icon.icon_name = name;
        } else if (data?.get_type_string() === 'ay' && data.get_size() > 0) {
            if (node.iconData?.equal(data))
                return;
            node.iconData = data;
            icon.gicon = Gio.BytesIcon.new(data.get_data_as_bytes());
        } else {
            node.iconData = null;
            icon.gicon = null;
        }
        icon.visible = icon.gicon !== null;
    }

    destroy() {
        if (this._updateId)
            GLib.source_remove(this._updateId);
        this._updateId = 0;

        this._proxy.disconnectObject(this);
        this._cancellable.cancel();
        this.menu.destroy();
        this._nodes.clear();
    }
}
