// The window with the icons of one monitor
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

import Adw from 'gi://Adw?version=1';
import Gdk from 'gi://Gdk?version=4.0';
import GObject from 'gi://GObject';
import Graphene from 'gi://Graphene';
import Gsk from 'gi://Gsk?version=4.0';
import Gtk from 'gi://Gtk?version=4.0';

import {clamp} from './util.js';
import {isX11} from './x11.js';

const SPACING = 2;

function withAlpha(color, alpha) {
    const {red, green, blue} = color;
    return new Gdk.RGBA({red, green, blue, alpha});
}

// Draws the icons, and the rectangles below them
class IconGrid extends Gtk.Widget {
    static {
        GObject.registerClass({
            GTypeName: 'DesktopIconGrid',
        }, this);
    }

    constructor() {
        super({
            css_classes: ['icon-grid'],
            accessible_role: Gtk.AccessibleRole.LIST,
            focusable: true,
            hexpand: true,
            vexpand: true,
        });

        this.getItemRect = null;
        this.dropRects = [];
        this.rubberBand = null;
        this._popovers = new Set();
    }

    addPopover(popover) {
        popover.set_parent(this);
        this._popovers.add(popover);
    }

    removePopover(popover) {
        if (this._popovers.delete(popover))
            popover.unparent();
    }

    vfunc_measure() {
        return [0, 0, -1, -1];
    }

    vfunc_size_allocate() {
        for (let child = this.get_first_child(); child; child = child.get_next_sibling()) {
            if (this._popovers.has(child)) {
                child.present();
                continue;
            }

            const {x, y, width, height} = this.getItemRect(child);
            // All of them get the size of their cell, but GTK wants to be asked
            child.measure(Gtk.Orientation.HORIZONTAL, -1);
            child.measure(Gtk.Orientation.VERTICAL, width);
            const transform = Gsk.Transform.new().translate(new Graphene.Point({x, y}));
            child.allocate(width, height, -1, transform);
        }
    }

    _drawRect(snapshot, {x, y, width, height}, radius, fillAlpha, borderAlpha) {
        const accent = Adw.StyleManager.get_default().accent_color_rgba;
        const bounds = new Graphene.Rect().init(x, y, width, height);
        const outline = new Gsk.RoundedRect().init_from_rect(bounds,
            Math.min(radius, width / 2, height / 2));

        snapshot.push_rounded_clip(outline);
        snapshot.append_color(withAlpha(accent, fillAlpha), bounds);
        snapshot.pop();
        const border = withAlpha(accent, borderAlpha);
        snapshot.append_border(outline, [1, 1, 1, 1], [border, border, border, border]);
    }

    vfunc_snapshot(snapshot) {
        // A window is not shown until something has been drawn, so there would
        // be nothing to click on if there are no icons. This can't be seen.
        snapshot.append_color(new Gdk.RGBA({red: 0, green: 0, blue: 0, alpha: 0.001}),
            new Graphene.Rect().init(0, 0, this.get_width(), this.get_height()));

        this.dropRects.forEach(rect => this._drawRect(snapshot, rect, 10, 0.4, 1));

        for (let child = this.get_first_child(); child; child = child.get_next_sibling()) {
            if (!this._popovers.has(child))
                this.snapshot_child(child, snapshot);
        }

        if (this.rubberBand)
            this._drawRect(snapshot, this.rubberBand, 5, 0.2, 0.8);
    }
}

export class DesktopWindow extends Gtk.Window {
    static {
        GObject.registerClass({
            GTypeName: 'DesktopIconsWindow',
        }, this);
    }

    constructor(manager, monitor) {
        super({
            css_classes: ['desktop-icons-window'],
            decorated: false,
            deletable: false,
        });

        this._manager = manager;
        this._items = [];

        // The shell blurs what is below the menus
        const updateBlur = () => {
            if (manager.shellSettings.get_boolean('blur-effects'))
                this.add_css_class('blurred');
            else
                this.remove_css_class('blurred');
        };
        const blurId = manager.shellSettings.connect('changed::blur-effects', updateBlur);
        this.connect('destroy', () => manager.shellSettings.disconnect(blurId));
        updateBlur();
        if (isX11())
            this.add_css_class('x11');

        this.grid = new IconGrid();
        this.grid.getItemRect = item => {
            const {x, y, width, height} = this._getCellRect(item.cell);
            return {
                x: x + SPACING,
                y: y + SPACING,
                width: width - 2 * SPACING,
                height: height - 2 * SPACING,
            };
        };
        this.child = this.grid;

        this.connect('close-request', () => true);
        this.setMonitor(monitor);
    }

    // The window covers the work area of its monitor. The shell sets its
    // position, and the size too, but knowing that size from the start avoids
    // a resize.
    setMonitor(monitor) {
        this.monitor = monitor;
        const {scaleFactor, marginLeft, marginTop, marginRight, marginBottom} = monitor;

        this._x = monitor.x + Math.floor(marginLeft / scaleFactor);
        this._y = monitor.y + Math.floor(marginTop / scaleFactor);
        this._width = Math.floor((monitor.width - marginLeft - marginRight) / scaleFactor);
        this._height = Math.floor((monitor.height - marginTop - marginBottom) / scaleFactor);

        this.title = monitor.title;
        this.set_default_size(this._width, this._height);

        this.updateGrid();
    }

    updateGrid() {
        const {width, height} = this._manager.iconSize;
        this.columns = Math.max(1, Math.floor(this._width / (width + 4 * SPACING)));
        this.rows = Math.max(1, Math.floor(this._height / (height + 4 * SPACING)));
        this._cells = new Array(this.columns * this.rows).fill(null);
        this._items.forEach(item => (item.cell = [0, 0]));
        this.grid.queue_allocate();
    }

    _getCellRect([column, row]) {
        return {
            x: Math.floor(this._width * column / this.columns),
            y: Math.floor(this._height * row / this.rows),
            width: Math.floor(this._width / this.columns),
            height: Math.floor(this._height / this.rows),
        };
    }

    toGlobal(x, y) {
        return [x + this._x, y + this._y];
    }

    toLocal(x, y) {
        return [x - this._x, y - this._y];
    }

    // Positions of icons are the global ones of the place they are drawn at
    getCellPosition(cell) {
        const {x, y} = this._getCellRect(cell);
        return this.toGlobal(x + SPACING, y + SPACING);
    }

    getCellAt(globalX, globalY) {
        const [x, y] = this.toLocal(globalX, globalY);
        return [
            clamp(Math.floor(x * this.columns / this._width), 0, this.columns - 1),
            clamp(Math.floor(y * this.rows / this._height), 0, this.rows - 1),
        ];
    }

    containsPosition(globalX, globalY) {
        const {width, height, scaleFactor} = this.monitor;
        const x = globalX - this.monitor.x;
        const y = globalY - this.monitor.y;
        return x >= 0 && x < width / scaleFactor && y >= 0 && y < height / scaleFactor;
    }

    getDistance(globalX, globalY) {
        const [x, y] = this.toLocal(globalX, globalY);
        return Math.hypot(x - this._width / 2, y - this._height / 2);
    }

    get isFull() {
        return this._cells.every(item => item !== null);
    }

    getItemInCell([column, row]) {
        return this._cells[row * this.columns + column];
    }

    _getFreeCells() {
        const cells = [];
        for (let column = 0; column < this.columns; column++) {
            for (let row = 0; row < this.rows; row++) {
                if (!this.getItemInCell([column, row]))
                    cells.push([column, row]);
            }
        }
        return cells;
    }

    // Columns are filled first, starting from the configured corner
    getFirstFreeCell(corner) {
        const cells = this._getFreeCells();
        const order = ([column, row]) => {
            const c = corner.endsWith('right') ? this.columns - 1 - column : column;
            const r = corner.startsWith('bottom') ? this.rows - 1 - row : row;
            return c * this.rows + r;
        };
        return cells.sort((a, b) => order(a) - order(b))[0];
    }

    getClosestFreeCell(globalX, globalY) {
        const cell = this.getCellAt(globalX, globalY);
        if (!this.getItemInCell(cell))
            return cell;

        const distance = other => {
            const [x, y] = this.getCellPosition(other);
            return Math.hypot(x - globalX, y - globalY);
        };
        return this._getFreeCells().sort((a, b) => distance(a) - distance(b))[0];
    }

    clearCells() {
        this._cells.fill(null);
    }

    addItem(item, cell) {
        const [column, row] = cell;
        this._cells[row * this.columns + column] = item;
        item.cell = cell;

        if (item.window !== this) {
            item.window?.removeItem(item);
            item.window = this;
            this._items.push(item);
            item.set_parent(this.grid);
        }
        this.grid.queue_allocate();
    }

    removeItem(item) {
        this._cells = this._cells.map(i => i === item ? null : i);
        this._items = this._items.filter(i => i !== item);
        item.unparent();
        item.window = null;
    }

    getItemAt(x, y) {
        return this._items.find(item => {
            const [success, point] = this.grid.compute_point(item, new Graphene.Point({x, y}));
            return success && item.containsPoint(point.x, point.y);
        }) ?? null;
    }

    getItemsIn({x, y, width, height}) {
        const rect = new Graphene.Rect().init(x, y, width, height);
        return this._items.filter(item => item.intersects(rect));
    }

    setDropCells(cells) {
        this.grid.dropRects = cells.map(cell => this._getCellRect(cell));
        this.grid.queue_draw();
    }

    setRubberBand(rect) {
        this.grid.rubberBand = rect;
        this.grid.queue_draw();
    }

    removeAllItems() {
        [...this._items].forEach(item => this.removeItem(item));
    }
}
