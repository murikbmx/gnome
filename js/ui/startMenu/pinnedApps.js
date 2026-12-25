import Shell from 'gi://Shell';

import * as ParentalControlsManager from '../../misc/parentalControlsManager.js';
import * as Signals from '../../misc/signals.js';

const PINNED_APPS_KEY = 'start-menu-pinned-apps';
const NEW_APPS_KEY = 'start-menu-new-apps';

/**
 * The list of applications pinned to the start menu
 */
export class PinnedApps extends Signals.EventEmitter {
    constructor() {
        super();

        global.settings.connectObject(
            `changed::${PINNED_APPS_KEY}`, () => this.emit('changed'),
            `writable-changed::${PINNED_APPS_KEY}`, () => this.emit('changed'),
            this);
    }

    destroy() {
        global.settings.disconnectObject(this);
        this.emit('destroy');
    }

    get writable() {
        return global.settings.is_writable(PINNED_APPS_KEY);
    }

    get _ids() {
        return global.settings.get_strv(PINNED_APPS_KEY);
    }

    set _ids(ids) {
        global.settings.set_strv(PINNED_APPS_KEY, ids);
    }

    /**
     * @returns {Shell.App[]} the pinned applications that are installed
     */
    getApps() {
        const appSystem = Shell.AppSystem.get_default();
        const parentalControlsManager = ParentalControlsManager.getDefault();

        return [...new Set(this._ids)]
            .map(id => appSystem.lookup_app(id))
            .filter(app => app && parentalControlsManager.shouldShowApp(app.app_info));
    }

    includes(id) {
        return this._ids.includes(id);
    }

    toggle(id) {
        if (this.includes(id))
            this._ids = this._ids.filter(i => i !== id);
        else
            this._ids = [...this._ids, id];
    }

    /**
     * Change the order of the visible applications. Those that aren't
     * currently installed keep their place in the list.
     *
     * @param {string[]} visibleIds - IDs in the new order
     */
    reorder(visibleIds) {
        const queue = [...visibleIds];
        const ids = this._ids;
        const newIds = ids.map(id => visibleIds.includes(id) ? queue.shift() : id);

        if (newIds.some((id, i) => id !== ids[i]))
            this._ids = newIds;
    }
}

/**
 * Tracks applications that were installed and not looked at yet
 */
export class NewApps extends Signals.EventEmitter {
    constructor() {
        super();

        this._appSystem = Shell.AppSystem.get_default();
        this._installedIds = this._getInstalledIds();
        this._appSystem.connectObject('installed-changed',
            () => this._onInstalledChanged(), this);
    }

    destroy() {
        this._appSystem.disconnectObject(this);
    }

    _getInstalledIds() {
        return new Set(this._appSystem.get_installed()
            .filter(info => {
                try {
                    info.get_id(); // catch invalid file encodings
                } catch {
                    return false;
                }
                return info.should_show();
            })
            .map(info => info.get_id()));
    }

    _onInstalledChanged() {
        const oldIds = this._installedIds;
        this._installedIds = this._getInstalledIds();

        const newIds = [...this._installedIds].filter(id => !oldIds.has(id));
        if (newIds.length === 0)
            return;

        const ids = new Set([...global.settings.get_strv(NEW_APPS_KEY), ...newIds]);
        global.settings.set_strv(NEW_APPS_KEY, [...ids]);
    }

    includes(id) {
        return global.settings.get_strv(NEW_APPS_KEY).includes(id);
    }

    remove(id) {
        const ids = global.settings.get_strv(NEW_APPS_KEY);
        if (ids.includes(id))
            global.settings.set_strv(NEW_APPS_KEY, ids.filter(i => i !== id));
    }
}
