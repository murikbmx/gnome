import Clutter from 'gi://Clutter';
import Cogl from 'gi://Cogl';
import GObject from 'gi://GObject';

import {WobblyModel} from './wobblyModel.js';

const N_TILES = 6;
const N_TILES_MAXIMIZE = 10;

// Duration of one step of the model, in milliseconds
const STEP_TIME = 12;

// The effect ends when the model has settled, not after a given time,
// so this only needs to be longer than any window drag
const MAX_DURATION = 24 * 60 * 60 * 1000;

// Room for the offscreen buffer being slightly bigger than the window
const PAINT_MARGIN = 4;

/** @enum {number} */
export const WobbleType = {
    MOVE: 0,
    MAXIMIZE: 1,
    UNMAXIMIZE: 2,
};

/**
 * Makes a window wobble like jelly. After start() has been called the effect
 * removes itself from the window as soon as it has settled; in the case of
 * WobbleType.MOVE not before release() has been called.
 */
export class WobblyEffect extends Clutter.DeformEffect {
    static {
        GObject.registerClass(this);
    }

    constructor(type) {
        super();

        this._type = type;
        this._released = type !== WobbleType.MOVE;
        this._model = null;
        this._timeline = null;

        const nTiles = type === WobbleType.MAXIMIZE ? N_TILES_MAXIMIZE : N_TILES;
        this.set_n_tiles(nTiles, nTiles);
    }

    get type() {
        return this._type;
    }

    get released() {
        return this._released;
    }

    /**
     * @param {number=} grabX - stage X coordinate the window is dragged at
     * @param {number=} grabY - stage Y coordinate the window is dragged at
     */
    start(grabX, grabY) {
        const actor = this.get_actor();

        [this._width, this._height] = actor.get_size();
        [this._x, this._y] = actor.get_position();
        this._offsetX = 0;
        this._offsetY = 0;
        this._lastElapsed = 0;

        this._model = new WobblyModel(this._width, this._height);

        switch (this._type) {
        case WobbleType.MOVE:
            this._model.grab(grabX - this._x, grabY - this._y);
            actor.connectObject('notify::allocation',
                () => this._onAllocationChanged(), this);
            break;
        case WobbleType.MAXIMIZE:
            this._model.pushFromCorners();
            break;
        case WobbleType.UNMAXIMIZE:
            this._model.pushFromCenter();
            break;
        }

        // A timeline doesn't advance while its actor is hidden, so
        // the effect would stay around if the window went away
        actor.connectObject(
            'notify::mapped', () => this.stop(),
            'destroy', () => this.stop(), this);

        this._timeline = new Clutter.Timeline({actor, duration: MAX_DURATION});
        this._timeline.connectObject(
            'new-frame', (_timeline, elapsed) => this._onNewFrame(elapsed),
            'completed', () => this.stop(), this);
        this._timeline.start();
    }

    release() {
        this._released = true;

        // Nothing will happen anymore if the window was held still
        if (this._timeline && !this._timeline.is_playing())
            this.stop();
    }

    stop() {
        this._timeline?.disconnectObject(this);
        this._timeline?.stop();
        this._timeline = null;

        const actor = this.get_actor();
        actor?.disconnectObject(this);
        actor?.remove_effect(this);
    }

    _onAllocationChanged() {
        const [x, y] = this.get_actor().get_position();
        const deltaX = x - this._x;
        const deltaY = y - this._y;

        if (deltaX === 0 && deltaY === 0)
            return;

        [this._x, this._y] = [x, y];

        // Only the grabbed part follows the pointer right away, the
        // rest stays in place until it is pulled along by the springs
        this._offsetX -= deltaX;
        this._offsetY -= deltaY;
        this._model.moveGrabbed(deltaX, deltaY);

        if (!this._timeline.is_playing())
            this._timeline.start();
    }

    _onNewFrame(elapsed) {
        if (this._released && !this._model.moving) {
            this.stop();
            return;
        }

        this._model.step((elapsed - this._lastElapsed) / STEP_TIME);
        this._lastElapsed = elapsed;
        this.invalidate();

        // Don't draw frames while the window is held still
        if (!this._released && this._model.atRest)
            this._timeline.pause();
    }

    vfunc_modify_paint_volume(volume) {
        if (!this._model)
            return true;

        const origin = volume.get_origin();
        const scaleX = volume.get_width() / this._width;
        const scaleY = volume.get_height() / this._height;
        const [x1, y1, x2, y2] = this._model.getBounds();

        volume.union_box(new Clutter.ActorBox({
            x1: origin.x + (x1 + this._offsetX) * scaleX - PAINT_MARGIN,
            y1: origin.y + (y1 + this._offsetY) * scaleY - PAINT_MARGIN,
            x2: origin.x + (x2 + this._offsetX) * scaleX + PAINT_MARGIN,
            y2: origin.y + (y2 + this._offsetY) * scaleY + PAINT_MARGIN,
        }));

        return true;
    }

    vfunc_paint_target(node, paintContext) {
        // Clutter.DeformEffect relies on the depth buffer, but it is only
        // cleared when painting to a monitor. Without this the window would
        // be missing in screenshots and screen recordings.
        paintContext.get_framebuffer().clear4f(
            Cogl.BufferBit.DEPTH, 0, 0, 0, 0);

        super.vfunc_paint_target(node, paintContext);
    }

    vfunc_deform_vertex(width, height, vertex) {
        const [x, y] = this._model.getPoint(vertex.tx, vertex.ty);

        // The window may have been resized since the effect was started
        vertex.x = (x + this._offsetX) * width / this._width;
        vertex.y = (y + this._offsetY) * height / this._height;
    }
}
