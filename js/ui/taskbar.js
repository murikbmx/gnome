// Placeholder: replaced by the real implementation on its feature branch.
import GObject from 'gi://GObject';
import * as PanelMenu from './panelMenu.js';

export const TaskbarButton = GObject.registerClass(
class TaskbarButton extends PanelMenu.Button {
    constructor() {
        super(0.5, 'TaskbarButton', true);
        this.hide();
        this.container.hide();
    }
});
