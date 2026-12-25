import Clutter from 'gi://Clutter';
import Cogl from 'gi://Cogl';
import GObject from 'gi://GObject';
import Shell from 'gi://Shell';
import St from 'gi://St';

const CORNER_DECLARATIONS = `
uniform vec2 actor_size;
uniform float corner_radius;
`;

const CORNER_CODE = `
vec2 corner = abs(cogl_tex_coord_in[0].xy * actor_size - actor_size * 0.5) -
    (actor_size * 0.5 - corner_radius);
float distance_to_edge = length(max(corner, 0.0)) - corner_radius;
cogl_color_out *= clamp(0.5 - distance_to_edge, 0.0, 1.0);
`;

const RoundedCornersEffect = GObject.registerClass(
class RoundedCornersEffect extends Clutter.ShaderEffect {
    vfunc_get_static_snippet() {
        return Cogl.Snippet.new(Cogl.SnippetHook.FRAGMENT,
            CORNER_DECLARATIONS, CORNER_CODE);
    }

    update(width, height, radius) {
        this.set_uniform_float('actor_size', 2, [width, height]);
        this.set_uniform_float('corner_radius', 1, [radius]);
        this.queue_repaint();
    }
});

// Unlike get_transformed_position(), this doesn't include animations
function getStagePosition(actor) {
    let x = 0, y = 0;
    for (; actor && actor !== global.stage; actor = actor.get_parent()) {
        const box = actor.get_allocation_box();
        x += box.x1;
        y += box.y1;
    }
    return [x, y];
}

/**
 * A blurred copy of what is below an actor, with rounded corners.
 *
 * Shell.BlurMode.BACKGROUND can't be used for actors that are drawn to a
 * buffer of their own first, like menus and the panel, as there is nothing
 * below them in there. This blurs clones of the parts of `sources` that are at
 * the same place instead. The result is cached until a source changes.
 */
export const BlurBackdrop = GObject.registerClass(
class BlurBackdrop extends Clutter.Actor {
    /**
     * @param {object} params
     * @param {Clutter.Actor[]} params.sources - what is below, from bottom to top
     * @param {number} params.blurRadius
     * @param {number} params.cornerRadius - in logical pixels
     * @param {string?} params.tintClass - style class of a layer above the blur
     */
    constructor({sources, blurRadius, cornerRadius = 0, tintClass = null}) {
        super({clip_to_allocation: true});

        this._blurRadius = blurRadius;
        this._cornerRadius = cornerRadius;

        this._blur = new Shell.BlurEffect({mode: Shell.BlurMode.ACTOR});
        this._content = new Clutter.Actor({
            clip_to_allocation: true,
            effect: this._blur,
        });
        sources.forEach(source => this._content.add_child(new Clutter.Clone({source})));
        this.add_child(this._content);

        this._tint = null;
        if (tintClass) {
            this._tint = new St.Widget({style_class: tintClass});
            this.add_child(this._tint);
        }

        this._corners = new RoundedCornersEffect();
        this.add_effect(this._corners);
    }

    set cornerRadius(radius) {
        if (this._cornerRadius === radius)
            return;
        this._cornerRadius = radius;
        this.queue_relayout();
    }

    vfunc_get_preferred_width() {
        return [0, 0];
    }

    vfunc_get_preferred_height() {
        return [0, 0];
    }

    vfunc_allocate(box) {
        this.set_allocation(box);

        const [width, height] = box.get_size();
        const {scaleFactor} = St.ThemeContext.get_for_stage(global.stage);
        this._blur.radius = this._blurRadius * scaleFactor;
        this._corners.update(width, height, this._cornerRadius * scaleFactor);

        const childBox = new Clutter.ActorBox();
        childBox.set_size(width, height);
        this._content.allocate(childBox);
        this._tint?.allocate(childBox);
        for (const clone of this._content)
            clone.allocate_preferred_size(0, 0);
        this.updateOffset();
    }

    /**
     * Has to be called when a parent is moved. Animations are not taken into
     * account, so the blurred copy moves along with the parent in these.
     */
    updateOffset() {
        const [x, y] = getStagePosition(this);
        for (const clone of this._content) {
            const [sourceX, sourceY] = clone.source ? getStagePosition(clone.source) : [0, 0];
            clone.set_translation(sourceX - x, sourceY - y, 0);
        }
    }
});
