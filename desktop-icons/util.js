// Helpers to start programs and to deal with file names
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
import GLib from 'gi://GLib';
import GnomeDesktop from 'gi://GnomeDesktop?version=4.0';

import {gettext as _} from 'gettext';

const TERMINAL_SCHEMA = 'org.gnome.desktop.default-applications.terminal';

const DOUBLE_EXTENSIONS = ['.gz', '.bz2', '.sit', '.Z', '.bz', '.xz', '.zst'];

/** @returns {Gio.File} */
export function getDesktopDir() {
    const path = GLib.get_user_special_dir(GLib.UserDirectory.DIRECTORY_DESKTOP) ??
        GLib.build_filenamev([GLib.get_home_dir(), 'Desktop']);
    return Gio.File.new_for_path(path);
}

/**
 * @param {string} schemaId
 * @returns {Gio.Settings?}
 */
export function getOptionalSettings(schemaId) {
    const schema = Gio.SettingsSchemaSource.get_default().lookup(schemaId, true);
    return schema ? new Gio.Settings({settings_schema: schema}) : null;
}

// Without a scope of their own, programs would be a part of the shell's
// service, and share its fate.
function moveToScope(name, pid) {
    GnomeDesktop.start_systemd_scope(name, pid, null, null, null, (o, res) => {
        try {
            GnomeDesktop.start_systemd_scope_finish(res);
        } catch (e) {
            console.debug(`Failed to move ${name} to a scope: ${e.message}`);
        }
    });
}

/**
 * @param {number} time - the time of the event that causes the launch
 * @returns {Gdk.AppLaunchContext}
 */
export function createLaunchContext(time = Gdk.CURRENT_TIME) {
    const context = Gdk.Display.get_default().get_app_launch_context();
    context.set_timestamp(time);
    context.connect('launched', (_context, appInfo, platformData) => {
        // There is no process ID for programs started through D-Bus
        const pid = platformData.lookup_value('pid', new GLib.VariantType('i'));
        if (pid)
            moveToScope(appInfo.get_id() ?? appInfo.get_executable(), pid.get_int32());
    });
    return context;
}

/**
 * @param {string[]} argv
 * @param {string?} cwd
 * @param {object} environment - additional environment variables
 */
export function spawn(argv, cwd = null, environment = {}) {
    const launcher = new Gio.SubprocessLauncher();
    launcher.set_cwd(cwd ?? GLib.get_home_dir());
    for (const [name, value] of Object.entries(environment))
        launcher.setenv(name, value, true);

    const pid = parseInt(launcher.spawnv(argv).get_identifier());
    if (pid)
        moveToScope(GLib.path_get_basename(argv[0]), pid);
}

/**
 * @param {string} cwd
 */
export function launchTerminal(cwd) {
    const exec = getOptionalSettings(TERMINAL_SCHEMA)?.get_string('exec');
    const terminals = ['xdg-terminal-exec', exec, 'kgx', 'gnome-terminal'];
    const terminal = terminals.find(t => t && GLib.find_program_in_path(t));
    if (!terminal)
        throw new Error(_('No terminal is installed'));

    const argv = [terminal];
    if (terminal === 'xdg-terminal-exec')
        argv.push(`--dir=${cwd}`);
    spawn(argv, cwd);
}

/**
 * Splits a file name in a way that keeps extensions like ".tar.gz" together
 *
 * @param {string} name
 * @returns {string[]} the base name and the extension
 */
export function splitExtension(name) {
    const second = DOUBLE_EXTENSIONS.find(e => name.endsWith(e)) ?? '';
    const base = name.slice(0, name.length - second.length);
    const dot = base.lastIndexOf('.');
    const length = dot > 0 ? dot : base.length;
    return [name.slice(0, length), name.slice(length)];
}

/**
 * @param {string} a
 * @param {string} b
 * @returns {number}
 */
export function compareNames(a, b) {
    return a.localeCompare(b, undefined, {sensitivity: 'accent', numeric: true});
}

/**
 * @param {number} value
 * @param {number} min
 * @param {number} max
 * @returns {number}
 */
export function clamp(value, min, max) {
    return Math.max(min, Math.min(value, max));
}
