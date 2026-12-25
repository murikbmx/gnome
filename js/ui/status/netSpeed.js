// Adapted from the Net Speed extension by Alynx Zhou
// (https://github.com/AlynxZhou/gnome-shell-extension-net-speed)
// SPDX-License-Identifier: GPL-2.0-or-later

import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import GObject from 'gi://GObject';
import St from 'gi://St';

import * as PanelMenu from '../panelMenu.js';

const REFRESH_INTERVAL = 3; // seconds
const SPEED_UNITS = ['B/s', 'K/s', 'M/s', 'G/s', 'T/s', 'P/s', 'E/s', 'Z/s', 'Y/s'];
const VIRTUAL_IFACE_PREFIXES = [
    'lo', 'ifb', 'lxdbr', 'virbr', 'br', 'vnet', 'tun', 'tap', 'docker', 'utun',
    'wg', 'veth',
];

/**
 * @param {number} amount - bytes per second
 * @returns {string}
 */
function formatSpeed(amount) {
    let unitIndex = 0;
    while (amount >= 1000 && unitIndex < SPEED_UNITS.length - 1) {
        amount /= 1000;
        ++unitIndex;
    }

    // Three significant digits: 100 M/s, 10.1 M/s, 1.01 M/s
    let digits = 2;
    if (amount >= 100 || amount < 0.01)
        digits = 0;
    else if (amount >= 10)
        digits = 1;

    return `${amount.toFixed(digits)} ${SPEED_UNITS[unitIndex]}`;
}

/**
 * @param {string} contents - the contents of /proc/net/dev
 * @returns {{down: number, up: number}} transferred bytes of all real interfaces
 */
function sumTraffic(contents) {
    const sum = {down: 0, up: 0};

    for (const line of contents.split('\n')) {
        const [name, counters] = line.trim().split(/:\s*/);
        if (!counters || VIRTUAL_IFACE_PREFIXES.some(p => name.startsWith(p)))
            continue;

        const fields = counters.split(/\s+/).map(Number);
        sum.down += fields[0] || 0;
        sum.up += fields[8] || 0;
    }

    return sum;
}

export const NetSpeedIndicator = GObject.registerClass(
class NetSpeedIndicator extends PanelMenu.Button {
    constructor() {
        super(0.0, _('Network Speed'), true);

        this.add_style_class_name('net-speed');

        this._file = Gio.File.new_for_path('/proc/net/dev');
        this._decoder = new TextDecoder();
        this._lastSum = null;

        this._label = new St.Label({
            style_class: 'net-speed-label',
            y_align: Clutter.ActorAlign.CENTER,
        });
        this.add_child(this._label);
        this._update();

        this._timeoutId = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, REFRESH_INTERVAL, () => {
            this._update();
            return GLib.SOURCE_CONTINUE;
        });
        GLib.Source.set_name_by_id(this._timeoutId, '[gnome-shell] NetSpeedIndicator');
    }

    _onDestroy() {
        GLib.source_remove(this._timeoutId);
        super._onDestroy();
    }

    _update() {
        let up = 0, down = 0;

        try {
            const [, contents] = this._file.load_contents(null);
            const sum = sumTraffic(this._decoder.decode(contents));

            // The counters go back when an interface disappears
            if (this._lastSum) {
                up = Math.max(sum.up - this._lastSum.up, 0) / REFRESH_INTERVAL;
                down = Math.max(sum.down - this._lastSum.down, 0) / REFRESH_INTERVAL;
            }
            this._lastSum = sum;
        } catch (e) {
            if (!this._failed)
                console.warn(`Failed to read the network counters: ${e.message}`);
            this._failed = true;
        }

        this._label.text = `↑ ${formatSpeed(up)}\n↓ ${formatSpeed(down)}`;
    }
});
