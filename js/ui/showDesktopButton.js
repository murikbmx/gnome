// Placeholder: replaced by the real implementation on its feature branch.
import GObject from 'gi://GObject';
import * as PanelMenu from './panelMenu.js';

export const ShowDesktopButton = GObject.registerClass(
class ShowDesktopButton extends PanelMenu.Button {
    constructor() {
        super(0.5, 'ShowDesktopButton', true);
        this.hide();
        this.container.hide();
    }
});
