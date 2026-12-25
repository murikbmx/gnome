import GLib from 'gi://GLib';
import GObject from 'gi://GObject';
import Meta from 'gi://Meta';

import * as Main from '../main.js';

import {QuickToggle, SystemIndicator} from '../quickSettings.js';

const ScreenshotToggle = GObject.registerClass(
class ScreenshotToggle extends QuickToggle {
    constructor() {
        super({
            title: _('Screenshot'),
            iconName: 'screenshooter-symbolic',
            toggleMode: false,
        });

        this.connect('clicked', () => this._openScreenshotUI());

        Main.sessionMode.connectObject('updated', () => this._sync(), this);
        this._sync();
    }

    _openScreenshotUI() {
        // Wait for the menu to be gone, so that it isn't part of the screenshot
        const laters = global.compositor.get_laters();
        laters.add(Meta.LaterType.BEFORE_REDRAW, () => {
            Main.screenshotUI.open().catch(logError);
            return GLib.SOURCE_REMOVE;
        });
        Main.panel.statusArea.quickSettings.menu.close({animate: false});
    }

    _sync() {
        // The system item has its own button on the lock screen
        const {isLocked, isGreeter} = Main.sessionMode;
        this.visible = !isLocked && !isGreeter;
    }
});

export const Indicator = GObject.registerClass(
class Indicator extends SystemIndicator {
    constructor() {
        super();

        this.quickSettingsItems.push(new ScreenshotToggle());
    }
});
