// Placeholder: replaced by the real implementation on its feature branch.
import GObject from 'gi://GObject';
import * as PanelMenu from '../panelMenu.js';

export const TrayOverflowIndicator = GObject.registerClass(
class TrayOverflowIndicator extends PanelMenu.Button {
    constructor() {
        super(0.5, 'TrayOverflowIndicator', true);
        this.hide();
        this.container.hide();
    }
});
