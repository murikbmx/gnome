// Placeholder: replaced by the real implementation on its feature branch.
import GObject from 'gi://GObject';
import * as PanelMenu from '../panelMenu.js';

export const NetSpeedIndicator = GObject.registerClass(
class NetSpeedIndicator extends PanelMenu.Button {
    constructor() {
        super(0.5, 'NetSpeedIndicator', true);
        this.hide();
        this.container.hide();
    }
});
