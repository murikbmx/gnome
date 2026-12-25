import Clutter from 'gi://Clutter';
import GLib from 'gi://GLib';
import GObject from 'gi://GObject';
import St from 'gi://St';

import * as DND from '../dnd.js';

const REORDER_DELAY = 200;
const REORDER_ANIMATION_TIME = 200;

/**
 * A layout with a fixed number of equally sized columns, that are spread over
 * the available width. It animates its children to new positions.
 */
const GridLayout = GObject.registerClass(
class StartMenuGridLayout extends Clutter.LayoutManager {
    _init(columns) {
        super._init();

        this._columns = columns;
        this._animateNextAllocation = false;
    }

    get columns() {
        return this._columns;
    }

    animateNextAllocation() {
        this._animateNextAllocation = true;
        this.layout_changed();
    }

    _getChildSize(container) {
        let width = 0;
        let height = 0;

        for (const child of container) {
            if (!child.visible)
                continue;

            const [, , natWidth, natHeight] = child.get_preferred_size();
            width = Math.max(width, natWidth);
            height = Math.max(height, natHeight);
        }

        return [width, height];
    }

    // The distance between the start of a column and the start of the next
    _getColumnPitch(childWidth, availWidth) {
        if (this._columns < 2)
            return childWidth;
        return Math.max(childWidth, (availWidth - childWidth) / (this._columns - 1));
    }

    vfunc_get_preferred_width(container, _forHeight) {
        const [childWidth] = this._getChildSize(container);
        return [childWidth, childWidth * this._columns];
    }

    vfunc_get_preferred_height(container, _forWidth) {
        const nChildren = container.get_children().filter(c => c.visible).length;
        const [, childHeight] = this._getChildSize(container);
        const height = Math.ceil(nChildren / this._columns) * childHeight;
        return [height, height];
    }

    vfunc_allocate(container, box) {
        const [availWidth] = box.get_size();
        const [childWidth, childHeight] = this._getChildSize(container);
        const pitch = this._getColumnPitch(childWidth, availWidth);
        const rtl = container.get_text_direction() === Clutter.TextDirection.RTL;
        const childBox = new Clutter.ActorBox();
        const animate = this._animateNextAllocation;
        this._animateNextAllocation = false;

        const children = container.get_children().filter(c => c.visible);
        children.forEach((child, index) => {
            let column = index % this._columns;
            const row = Math.floor(index / this._columns);
            if (rtl)
                column = this._columns - column - 1;

            childBox.set_origin(
                box.x1 + Math.floor(column * pitch),
                box.y1 + row * childHeight);
            childBox.set_size(childWidth, childHeight);

            if (animate && child.has_allocation() && child.opacity > 0) {
                child.save_easing_state();
                child.set_easing_mode(Clutter.AnimationMode.EASE_OUT_QUAD);
                child.set_easing_duration(REORDER_ANIMATION_TIME);
                child.allocate(childBox);
                child.restore_easing_state();
            } else {
                child.allocate(childBox);
            }
        });
    }

    /**
     * @param {Clutter.Actor} container - the actor using the layout
     * @param {number} x - position relative to the container
     * @param {number} y - position relative to the container
     * @returns {number} the index of the item at the position, or -1
     */
    getIndexAt(container, x, y) {
        const [childWidth, childHeight] = this._getChildSize(container);
        if (childWidth === 0 || childHeight === 0)
            return -1;

        // The space between two columns belongs to the closest one
        const pitch = this._getColumnPitch(childWidth, container.width);
        let column = Math.floor((x + (pitch - childWidth) / 2) / pitch);
        const row = Math.floor(y / childHeight);
        if (column < 0 || column >= this._columns || row < 0)
            return -1;

        if (container.get_text_direction() === Clutter.TextDirection.RTL)
            column = this._columns - column - 1;

        return Math.min(row * this._columns + column, container.get_n_children() - 1);
    }
});

export const Grid = GObject.registerClass({
    Signals: {'order-changed': {}},
}, class StartMenuGrid extends St.Widget {
    _init(columns, params) {
        super._init({
            style_class: 'start-menu-grid',
            layout_manager: new GridLayout(columns),
            x_expand: true,
            ...params,
        });

        this._delegate = this;

        this._reorderId = 0;
        this._reorderIndex = -1;

        this.connect('destroy', () => this._cancelReorder());
    }

    get columns() {
        return this.layout_manager.columns;
    }

    animateNextAllocation() {
        if (this.mapped)
            this.layout_manager.animateNextAllocation();
    }

    _cancelReorder() {
        if (this._reorderId)
            GLib.source_remove(this._reorderId);
        this._reorderId = 0;
        this._reorderIndex = -1;
    }

    handleDragOver(source, _actor, x, y) {
        if (source.get_parent?.() !== this)
            return DND.DragMotionResult.CONTINUE;

        const index = this.layout_manager.getIndexAt(this, x, y);
        if (index === -1 || this.get_child_at_index(index) === source) {
            this._cancelReorder();
        } else if (index !== this._reorderIndex) {
            // Avoid items jumping around while the pointer passes over them
            this._cancelReorder();
            this._reorderIndex = index;
            this._reorderId = GLib.timeout_add(
                GLib.PRIORITY_DEFAULT, REORDER_DELAY, () => {
                    this._reorderId = 0;
                    this._reorderIndex = -1;
                    if (source.get_parent() !== this)
                        return GLib.SOURCE_REMOVE;
                    this.set_child_at_index(source, index);
                    this.animateNextAllocation();
                    return GLib.SOURCE_REMOVE;
                });
        }

        return DND.DragMotionResult.MOVE_DROP;
    }

    acceptDrop(source, _actor, x, y) {
        if (source.get_parent?.() !== this)
            return false;

        // Finish a move the pointer didn't rest long enough for
        if (this._reorderId) {
            const index = this.layout_manager.getIndexAt(this, x, y);
            this._cancelReorder();
            if (index !== -1) {
                this.set_child_at_index(source, index);
                this.animateNextAllocation();
            }
        }

        this.emit('order-changed');
        return true;
    }
});
