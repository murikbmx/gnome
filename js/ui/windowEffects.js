import Meta from 'gi://Meta';
import St from 'gi://St';

import * as Main from './main.js';

import {WobblyEffect, WobbleType} from './windowEffects/wobblyEffect.js';

const WOBBLY_WINDOWS_KEY = 'wobbly-windows';
const EFFECT_NAME = 'wobbly-window';

export class WindowEffects {
    constructor() {
        this._enabled = false;

        // Window actors which are about to change their size due to a
        // state change, with their frame rect before the change
        this._pendingSizeChanges = new Map();

        // The pointer or touch point that is dragging a window
        this._grabSprite = null;
    }

    // Called once from main.js after the layout manager has been initialised
    init() {
        global.settings.connect(`changed::${WOBBLY_WINDOWS_KEY}`,
            () => this._sync());
        St.Settings.get().connectObject(
            'notify::enable-animations', () => this._sync(),
            'notify::reduced-motion', () => this._sync(), this);
        this._sync();
    }

    _sync() {
        const {enableAnimations, reducedMotion} = St.Settings.get();
        const enabled =
            global.settings.get_boolean(WOBBLY_WINDOWS_KEY) &&
            enableAnimations &&
            reducedMotion !== St.ReducedMotion.REDUCE;

        if (this._enabled === enabled)
            return;

        this._enabled = enabled;

        if (enabled)
            this._enable();
        else
            this._disable();
    }

    _enable() {
        global.display.connectObject(
            'grab-op-begin', this._onGrabOpBegin.bind(this),
            'grab-op-end', this._onGrabOpEnd.bind(this), this);
        global.window_manager.connectObject(
            'size-change', this._onSizeChange.bind(this),
            'size-changed', this._onSizeChanged.bind(this),
            'minimize', (_wm, actor) => this._stopEffect(actor),
            'destroy', (_wm, actor) => {
                this._pendingSizeChanges.delete(actor);
                this._stopEffect(actor);
            }, this);
        Main.overview.connectObject('showing',
            () => this._stopAllEffects(), this);
    }

    _disable() {
        global.display.disconnectObject(this);
        global.window_manager.disconnectObject(this);
        Main.overview.disconnectObject(this);

        this._stopAllEffects();
        this._pendingSizeChanges.clear();
        this._grabSprite = null;
    }

    _stopEffect(actor) {
        actor.get_effect(EFFECT_NAME)?.stop();
    }

    _stopAllEffects() {
        for (const actor of global.get_window_actors())
            this._stopEffect(actor);
    }

    _startEffect(actor, type) {
        this._stopEffect(actor);

        const overviewOpen = Main.overview.visible && !Main.overview.closing;
        if (!actor.mapped || overviewOpen)
            return;

        // The first effect is the outermost one. If another effect (like the
        // dimming of windows with attached dialogs) came before this one, it
        // would cut off everything outside of the undeformed window.
        const otherEffects = actor.get_effects();
        otherEffects.forEach(e => actor.remove_effect(e));

        const effect = new WobblyEffect(type);
        actor.add_effect_with_name(EFFECT_NAME, effect);

        otherEffects.forEach(e => actor.add_effect(e));

        if (type === WobbleType.MOVE) {
            const coords = this._grabSprite?.get_coords();
            const [x, y] = coords ? [coords.x, coords.y] : global.get_pointer();
            effect.start(x, y);
        } else {
            effect.start();
        }
    }

    _onGrabOpBegin(_display, window, op, sprite) {
        if (op !== Meta.GrabOp.MOVING && op !== Meta.GrabOp.MOVING_UNCONSTRAINED)
            return;

        const actor = window?.get_compositor_private();
        if (!actor)
            return;

        this._grabSprite = sprite;
        this._startEffect(actor, WobbleType.MOVE);
    }

    _onGrabOpEnd(_display, window) {
        this._grabSprite = null;
        window?.get_compositor_private()?.get_effect(EFFECT_NAME)?.release();
    }

    _onSizeChange(_wm, actor, change) {
        this._pendingSizeChanges.set(actor, actor.meta_window.get_frame_rect());

        if (change !== Meta.SizeChange.UNMAXIMIZE)
            return;

        // Keep the effect when the window is unmaximized by dragging it
        if (actor.get_effect(EFFECT_NAME)?.type !== WobbleType.MOVE)
            this._startEffect(actor, WobbleType.UNMAXIMIZE);
    }

    _onSizeChanged(_wm, actor) {
        const oldRect = this._pendingSizeChanges.get(actor);
        if (!oldRect)
            return;

        this._pendingSizeChanges.delete(actor);

        const maximizeFlags = actor.meta_window.get_maximize_flags();
        if (maximizeFlags) {
            this._stopEffect(actor);

            if (maximizeFlags === Meta.MaximizeFlags.BOTH ||
                (maximizeFlags === Meta.MaximizeFlags.VERTICAL &&
                 this._tilingChanged(actor.meta_window, oldRect)))
                this._startEffect(actor, WobbleType.MAXIMIZE);
        } else {
            // The window was unmaximized while being dragged, start
            // over with its new size
            const effect = actor.get_effect(EFFECT_NAME);
            if (effect?.type === WobbleType.MOVE && !effect.released)
                this._startEffect(actor, WobbleType.MOVE);
        }
    }

    // Whether a tiled window got attached to or detached from a screen edge,
    // as opposed to only being resized along with the window next to it
    _tilingChanged(window, oldRect) {
        const rect = window.get_frame_rect();
        const monitor = Main.layoutManager.monitors[window.get_monitor()];
        if (!monitor)
            return false;

        const atLeft = r => r.x === monitor.x;
        const atRight = r => r.x + r.width === monitor.x + monitor.width;

        return oldRect.y !== rect.y ||
            oldRect.height !== rect.height ||
            atLeft(oldRect) !== atLeft(rect) ||
            atRight(oldRect) !== atRight(rect);
    }
}
