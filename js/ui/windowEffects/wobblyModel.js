/*
 * Copyright © 2005 Novell, Inc.
 * Copyright © 2022 Mauro Pepe
 *
 * Permission to use, copy, modify, distribute, and sell this software
 * and its documentation for any purpose is hereby granted without
 * fee, provided that the above copyright notice appear in all copies
 * and that both that copyright notice and this permission notice
 * appear in supporting documentation, and that the name of
 * Novell, Inc. not be used in advertising or publicity pertaining to
 * distribution of the software without specific, written prior permission.
 * Novell, Inc. makes no representations about the suitability of this
 * software for any purpose. It is provided "as is" without express or
 * implied warranty.
 *
 * NOVELL, INC. DISCLAIMS ALL WARRANTIES WITH REGARD TO THIS SOFTWARE,
 * INCLUDING ALL IMPLIED WARRANTIES OF MERCHANTABILITY AND FITNESS, IN
 * NO EVENT SHALL NOVELL, INC. BE LIABLE FOR ANY SPECIAL, INDIRECT OR
 * CONSEQUENTIAL DAMAGES OR ANY DAMAGES WHATSOEVER RESULTING FROM LOSS
 * OF USE, DATA OR PROFITS, WHETHER IN AN ACTION OF CONTRACT,
 * NEGLIGENCE OR OTHER TORTIOUS ACTION, ARISING OUT OF OR IN CONNECTION
 * WITH THE USE OR PERFORMANCE OF THIS SOFTWARE.
 *
 * Author: David Reveman <davidr@novell.com>
 *         Scott Moreau <oreaus@gmail.com>
 *         Mauro Pepe <https://github.com/hermes83/compiz-windows-effect>
 *
 * Spring model implemented by Kristian Hogsberg.
 */

// The model is a grid of masses connected by springs. The masses double as
// the control points of a bicubic Bézier patch, so the grid is always 4x4.
const GRID_SIZE = 4;

const FRICTION = 3.5;
const MAX_FRICTION = 10;
const SPRING_K = 3.8 * 0.5;
const MASS = 100 - 70;

// Part of the spring length used as the initial speed of an impulse
const IMPULSE_INTENSITY = 0.8;

// The model has settled when no mass is subject to a bigger force than this
const SETTLED_FORCE = 1;

// Forces and speeds below this cannot be noticed, not even added up over time
const REST_THRESHOLD = 0.02;

function bernstein(t) {
    const s = 1 - t;
    return [s * s * s, 3 * t * s * s, 3 * t * t * s, t * t * t];
}

export class WobblyModel {
    constructor(width, height) {
        this._width = width;
        this._height = height;
        this._friction = FRICTION;
        this._grabbedMass = null;

        this._masses = [];
        this._springs = [];

        // Whether the masses are still moving noticeably
        this.moving = false;
        // Whether the masses are (almost) completely still
        this.atRest = false;

        const hpad = width / (GRID_SIZE - 1);
        const vpad = height / (GRID_SIZE - 1);

        for (let row = 0; row < GRID_SIZE; row++) {
            for (let col = 0; col < GRID_SIZE; col++) {
                const mass = {
                    x: col * hpad,
                    y: row * vpad,
                    forceX: 0,
                    forceY: 0,
                    velocityX: 0,
                    velocityY: 0,
                    immobile: false,
                };
                const i = this._masses.push(mass) - 1;

                if (col > 0) {
                    this._springs.push({
                        a: this._masses[i - 1], b: mass,
                        offsetX: hpad, offsetY: 0,
                    });
                }

                if (row > 0) {
                    this._springs.push({
                        a: this._masses[i - GRID_SIZE], b: mass,
                        offsetX: 0, offsetY: vpad,
                    });
                }
            }
        }
    }

    _nearestMass(x, y) {
        let nearest = null;
        let minDistance = Infinity;

        for (const mass of this._masses) {
            const distance = Math.abs(mass.x - x) + Math.abs(mass.y - y);
            if (distance <= minDistance) {
                minDistance = distance;
                nearest = mass;
            }
        }

        return nearest;
    }

    // Pins the given masses and pushes the ones connected to them
    _pushFrom(pinnedMasses) {
        for (const mass of pinnedMasses)
            mass.immobile = true;

        this._friction = Math.min(this._friction * 2, MAX_FRICTION);

        for (const {a, b, offsetX, offsetY} of this._springs) {
            let pushed;
            if (a.immobile)
                pushed = b;
            else if (b.immobile)
                pushed = a;
            else
                continue;

            pushed.velocityX -= offsetX * IMPULSE_INTENSITY;
            pushed.velocityY -= offsetY * IMPULSE_INTENSITY;
        }

        this.step(0);
    }

    // Pins the part of the window which is closest to the pointer
    grab(x, y) {
        this._grabbedMass = this._nearestMass(x, y);
        this._grabbedMass.immobile = true;
    }

    moveGrabbed(deltaX, deltaY) {
        this._grabbedMass.x += deltaX;
        this._grabbedMass.y += deltaY;
        this.atRest = false;
    }

    pushFromCorners() {
        const last = GRID_SIZE - 1;
        this._pushFrom([
            this._masses[0],
            this._masses[last],
            this._masses[last * GRID_SIZE],
            this._masses[last * GRID_SIZE + last],
        ]);
    }

    pushFromCenter() {
        this._pushFrom([this._nearestMass(this._width / 2, this._height / 2)]);
    }

    // At least one iteration is done, even for less than one step
    step(steps) {
        let maxForce = 0;
        let maxSpeed = 0;

        for (let i = steps; i >= 0; i--) {
            for (const {a, b, offsetX, offsetY} of this._springs) {
                const springForceX = SPRING_K * (b.x - a.x - offsetX);
                a.forceX += springForceX;
                b.forceX -= springForceX;

                const springForceY = SPRING_K * (b.y - a.y - offsetY);
                a.forceY += springForceY;
                b.forceY -= springForceY;
            }

            for (const mass of this._masses) {
                if (!mass.immobile) {
                    const forceX = mass.forceX - this._friction * mass.velocityX;
                    const forceY = mass.forceY - this._friction * mass.velocityY;

                    mass.velocityX += forceX / MASS;
                    mass.velocityY += forceY / MASS;
                    mass.x += mass.velocityX;
                    mass.y += mass.velocityY;

                    maxForce = Math.max(maxForce,
                        Math.abs(forceX), Math.abs(forceY));
                    maxSpeed = Math.max(maxSpeed,
                        Math.abs(mass.velocityX), Math.abs(mass.velocityY));
                }

                mass.forceX = 0;
                mass.forceY = 0;
            }
        }

        this.moving = maxForce > SETTLED_FORCE;
        this.atRest = maxForce < REST_THRESHOLD && maxSpeed < REST_THRESHOLD;
    }

    // Maps a point of the undeformed window, given as fractions of its size
    getPoint(tx, ty) {
        const weightsX = bernstein(tx);
        const weightsY = bernstein(ty);
        let x = 0;
        let y = 0;

        for (let i = 0; i < this._masses.length; i++) {
            const weight =
                weightsX[i % GRID_SIZE] * weightsY[Math.floor(i / GRID_SIZE)];
            x += weight * this._masses[i].x;
            y += weight * this._masses[i].y;
        }

        return [x, y];
    }

    // A Bézier patch never leaves the bounding box of its control points
    getBounds() {
        const xs = this._masses.map(m => m.x);
        const ys = this._masses.map(m => m.y);
        return [
            Math.min(...xs), Math.min(...ys),
            Math.max(...xs), Math.max(...ys),
        ];
    }
}
