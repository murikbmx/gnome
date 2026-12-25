// Placeholder: replaced by the real implementation on its feature branch.
import GObject from 'gi://GObject';
import * as PanelMenu from './panelMenu.js';

export const StartMenuButton = GObject.registerClass(
class StartMenuButton extends PanelMenu.Button {
    constructor() {
        super(0.5, 'StartMenuButton', true);
        this.hide();
        this.container.hide();
    }
});
