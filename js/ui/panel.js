import Atk from 'gi://Atk';
import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import GObject from 'gi://GObject';
import Graphene from 'gi://Graphene';
import Meta from 'gi://Meta';
import Mtk from 'gi://Mtk';
import Shell from 'gi://Shell';
import St from 'gi://St';

import * as Config from '../misc/config.js';
import {BlurBackdrop} from './blurBackdrop.js';
import * as CtrlAltTab from './ctrlAltTab.js';
import * as DND from './dnd.js';
import * as PopupMenu from './popupMenu.js';
import * as PanelMenu from './panelMenu.js';
import {PanelColor} from './panelColor.js';
import {QuickSettingsMenu, SystemIndicator} from './quickSettings.js';
import * as Main from './main.js';
import * as Util from '../misc/util.js';

import * as RemoteAccessStatus from './status/remoteAccess.js';
import * as PowerProfileStatus from './status/powerProfiles.js';
import * as RFKillStatus from './status/rfkill.js';
import * as CameraStatus from './status/camera.js';
import * as VolumeStatus from './status/volume.js';
import * as BrightnessStatus from './status/brightness.js';
import * as SystemStatus from './status/system.js';
import * as LocationStatus from './status/location.js';
import * as NightLightStatus from './status/nightLight.js';
import * as DarkModeStatus from './status/darkMode.js';
import * as ScreenshotStatus from './status/screenshot.js';
import * as BacklightStatus from './status/backlight.js';
import * as ThunderboltStatus from './status/thunderbolt.js';
import * as AutoRotateStatus from './status/autoRotate.js';
import * as BackgroundAppsStatus from './status/backgroundApps.js';

import {DateMenuButton} from './dateMenu.js';
import {ATIndicator} from './status/accessibility.js';
import {InputSourceIndicator} from './status/keyboard.js';
import {NetSpeedIndicator} from './status/netSpeed.js';
import {RemovableDrivesIndicator} from './status/removableDrives.js';
import {TrayOverflowIndicator} from './status/trayOverflow.js';
import {StartMenuButton} from './startMenu.js';
import {TaskbarButton} from './taskbar.js';
import {ShowDesktopButton} from './showDesktopButton.js';
import {DwellClickIndicator} from './status/dwellClick.js';
import {ScreenRecordingIndicator, ScreenSharingIndicator} from './status/remoteAccess.js';

const BUTTON_DND_ACTIVATION_TIMEOUT = 250;

const N_QUICK_SETTINGS_COLUMNS = 2;

const PROXIMITY_DISTANCE = 20;
const PROXIMITY_UPDATE_INTERVAL = 200;

const BACKDROP_BLUR_RADIUS = 60;
const BACKDROP_CORNER_RADIUS = 8;

const INACTIVE_WORKSPACE_DOT_SCALE = 0.75;

const WorkspaceDot = GObject.registerClass({
    Properties: {
        'expansion': GObject.ParamSpec.double('expansion', null, null,
            GObject.ParamFlags.READWRITE,
            0.0, 1.0, 0.0),
        'width-multiplier': GObject.ParamSpec.double(
            'width-multiplier', null, null,
            GObject.ParamFlags.READWRITE,
            1.0, 10.0, 1.0),
    },
}, class WorkspaceDot extends Clutter.Actor {
    constructor(params = {}) {
        super({
            pivot_point: new Graphene.Point({x: 0.5, y: 0.5}),
            ...params,
        });

        this._dot = new St.Widget({
            style_class: 'workspace-dot',
            y_align: Clutter.ActorAlign.CENTER,
            pivot_point: new Graphene.Point({x: 0.5, y: 0.5}),
            request_mode: Clutter.RequestMode.WIDTH_FOR_HEIGHT,
        });
        this.add_child(this._dot);

        this.connect('notify::width-multiplier', () => this.queue_relayout());
        this.connect('notify::expansion', () => {
            this._updateVisuals();
            this.queue_relayout();
        });
        this._updateVisuals();

        this._destroying = false;
    }

    _updateVisuals() {
        const {expansion} = this;

        this._dot.set({
            opacity: Util.lerp(0.50, 1.0, expansion) * 255,
            scaleX: Util.lerp(INACTIVE_WORKSPACE_DOT_SCALE, 1.0, expansion),
            scaleY: Util.lerp(INACTIVE_WORKSPACE_DOT_SCALE, 1.0, expansion),
        });
    }

    vfunc_get_preferred_width(forHeight) {
        const factor = Util.lerp(1.0, this.widthMultiplier, this.expansion);
        return this._dot.get_preferred_width(forHeight).map(v => Math.round(v * factor));
    }

    vfunc_get_preferred_height(forWidth) {
        return this._dot.get_preferred_height(forWidth);
    }

    vfunc_allocate(box) {
        this.set_allocation(box);

        box.set_origin(0, 0);
        this._dot.allocate(box);
    }

    scaleIn() {
        this.set({
            scale_x: 0,
            scale_y: 0,
        });

        this.ease({
            duration: 500,
            mode: Clutter.AnimationMode.EASE_OUT_CUBIC,
            scale_x: 1.0,
            scale_y: 1.0,
        });
    }

    scaleOutAndDestroy() {
        this._destroying = true;

        this.ease({
            duration: 500,
            mode: Clutter.AnimationMode.EASE_OUT_CUBIC,
            scale_x: 0.0,
            scale_y: 0.0,
            onStopped: () => this.destroy(),
        });
    }

    get destroying() {
        return this._destroying;
    }
});

const WorkspaceIndicators = GObject.registerClass(
class WorkspaceIndicators extends St.BoxLayout {
    constructor() {
        super();

        this._workspacesAdjustment = Main.createWorkspacesAdjustment(this);
        this._workspacesAdjustment.connectObject(
            'notify::value', () => this._updateExpansion(),
            'notify::upper', () => this._recalculateDots(),
            this);

        for (let i = 0; i < this._workspacesAdjustment.upper; i++)
            this.insert_child_at_index(new WorkspaceDot(), i);
        this._updateExpansion();
    }

    _getActiveIndicators() {
        return [...this].filter(i => !i.destroying);
    }

    _recalculateDots() {
        const activeIndicators = this._getActiveIndicators();
        const nIndicators = activeIndicators.length;
        const targetIndicators = this._workspacesAdjustment.upper;

        let remaining = Math.abs(nIndicators - targetIndicators);
        while (remaining--) {
            if (nIndicators < targetIndicators) {
                const indicator = new WorkspaceDot();
                this.add_child(indicator);
                indicator.scaleIn();
            } else {
                const indicator = activeIndicators[nIndicators - remaining - 1];
                indicator.scaleOutAndDestroy();
            }
        }

        this._updateExpansion();
    }

    _updateExpansion() {
        const nIndicators = this._getActiveIndicators().length;
        const activeWorkspace = this._workspacesAdjustment.value;

        let widthMultiplier;
        if (nIndicators <= 2)
            widthMultiplier = 3.625;
        else if (nIndicators <= 5)
            widthMultiplier = 3.25;
        else
            widthMultiplier = 2.75;

        this.get_children().forEach((indicator, index) => {
            const distance = Math.abs(index - activeWorkspace);
            indicator.expansion = Math.clamp(1 - distance, 0, 1);
            indicator.widthMultiplier = widthMultiplier;
        });
    }
});

class ActivitiesButton extends PanelMenu.Button {
    static {
        GObject.registerClass(this);

        const bindingPool = this.get_binding_pool();

        bindingPool.install_closure(
            'toggle', Clutter.KEY_Return, Clutter.RELEASE_MASK,
            obj => {
                obj._toggleAction();
                return Clutter.EVENT_STOP;
            });
        bindingPool.install_closure(
            'toggle', Clutter.KEY_space, Clutter.RELEASE_MASK,
            obj => {
                obj._toggleAction();
                return Clutter.EVENT_STOP;
            });
    }

    _init() {
        super._init(0.0, null, true);

        this.set({
            name: 'panelActivities',
            accessible_role: Atk.Role.TOGGLE_BUTTON,
            /* Translators: If there is no suitable word for "Activities"
               in your language, you can use the word for "Overview". */
            accessible_name: _('Activities'),
        });

        this.add_child(new WorkspaceIndicators());

        Main.overview.connectObject('showing',
            () => this.add_style_pseudo_class('checked'),
            this);
        Main.overview.connectObject('hiding',
            () => this.remove_style_pseudo_class('checked'),
            this);

        this._xdndTimeOut = 0;

        this._clickGesture = new Clutter.ClickGesture();
        this._clickGesture.connect('recognize', () => {
            if (Main.overview.shouldToggleByCornerOrButton())
                Main.overview.toggle();
        });
        this.add_action(this._clickGesture);
    }

    handleDragOver(source, _actor, _x, _y, _time) {
        if (source !== Main.xdndHandler)
            return DND.DragMotionResult.CONTINUE;

        if (this._xdndTimeOut !== 0)
            GLib.source_remove(this._xdndTimeOut);
        this._xdndTimeOut = GLib.timeout_add_once(GLib.PRIORITY_DEFAULT, BUTTON_DND_ACTIVATION_TIMEOUT, () => {
            this._xdndToggleOverview();
        });
        GLib.Source.set_name_by_id(this._xdndTimeOut, '[gnome-shell] this._xdndToggleOverview');

        return DND.DragMotionResult.CONTINUE;
    }

    vfunc_scroll_event(event) {
        return Main.wm.handleWorkspaceScroll(event);
    }

    _toggleAction() {
        if (Main.overview.shouldToggleByCornerOrButton()) {
            Main.overview.toggle();
            return Clutter.EVENT_STOP;
        }

        return Clutter.EVENT_PROPAGATE;
    }

    _xdndToggleOverview() {
        const [x, y] = global.get_pointer();
        const pickedActor = global.stage.get_actor_at_pos(Clutter.PickMode.REACTIVE, x, y);

        if (pickedActor === this && Main.overview.shouldToggleByCornerOrButton())
            Main.overview.toggle();

        GLib.source_remove(this._xdndTimeOut);
        this._xdndTimeOut = 0;
    }
}

const UnsafeModeIndicator = GObject.registerClass(
class UnsafeModeIndicator extends SystemIndicator {
    _init() {
        super._init();

        this._indicator = this._addIndicator();
        this._indicator.icon_name = 'channel-insecure-symbolic';

        global.context.bind_property('unsafe-mode',
            this._indicator, 'visible',
            GObject.BindingFlags.SYNC_CREATE);
    }
});

const QuickSettings = GObject.registerClass(
class QuickSettings extends PanelMenu.Button {
    constructor() {
        super(0.0, C_('System menu in the top bar', 'System'), true);

        this._indicators = new St.BoxLayout({
            style_class: 'panel-status-indicators-box',
        });
        this.add_child(this._indicators);

        this.setMenu(new QuickSettingsMenu(this, N_QUICK_SETTINGS_COLUMNS));

        this._setupIndicators().catch(error =>
            logError(error, 'Failed to setup quick settings'));
    }

    async _setupIndicators() {
        if (Config.HAVE_NETWORKMANAGER) {
            /** @type {import('./status/network.js')} */
            const NetworkStatus = await import('./status/network.js');

            this._network = new NetworkStatus.Indicator();
        } else {
            this._network = null;
        }

        if (Config.HAVE_BLUETOOTH) {
            /** @type {import('./status/bluetooth.js')} */
            const BluetoothStatus = await import('./status/bluetooth.js');

            this._bluetooth = new BluetoothStatus.Indicator();
        } else {
            this._bluetooth = null;
        }

        this._system = new SystemStatus.Indicator();
        this._camera = new CameraStatus.Indicator();
        this._volumeOutput = new VolumeStatus.OutputIndicator();
        this._volumeInput = new VolumeStatus.InputIndicator();
        this._brightness = new BrightnessStatus.Indicator();
        this._remoteAccess = new RemoteAccessStatus.RemoteAccessApplet();
        this._location = new LocationStatus.Indicator();
        this._thunderbolt = new ThunderboltStatus.Indicator();
        this._nightLight = new NightLightStatus.Indicator();
        this._darkMode = new DarkModeStatus.Indicator();
        this._screenshot = new ScreenshotStatus.Indicator();
        this._backlight = new BacklightStatus.Indicator();
        this._powerProfiles = new PowerProfileStatus.Indicator();
        this._rfkill = new RFKillStatus.Indicator();
        this._autoRotate = new AutoRotateStatus.Indicator();
        this._unsafeMode = new UnsafeModeIndicator();
        this._backgroundApps = new BackgroundAppsStatus.Indicator();

        // add privacy-related indicators before any external indicators
        let pos = 0;
        this._indicators.insert_child_at_index(this._remoteAccess, pos++);
        this._indicators.insert_child_at_index(this._camera, pos++);
        this._indicators.insert_child_at_index(this._volumeInput, pos++);
        this._indicators.insert_child_at_index(this._location, pos++);

        // append all other indicators
        this._indicators.add_child(this._brightness);
        this._indicators.add_child(this._thunderbolt);
        this._indicators.add_child(this._nightLight);
        if (this._network)
            this._indicators.add_child(this._network);
        this._indicators.add_child(this._darkMode);
        this._indicators.add_child(this._backlight);
        if (this._bluetooth)
            this._indicators.add_child(this._bluetooth);
        this._indicators.add_child(this._rfkill);
        this._indicators.add_child(this._autoRotate);
        this._indicators.add_child(this._volumeOutput);
        this._indicators.add_child(this._unsafeMode);
        this._indicators.add_child(this._system);

        // add our quick settings items before any external ones
        const sibling = this.menu.getFirstItem();
        this._addItemsBefore(this._system.quickSettingsItems,
            sibling, N_QUICK_SETTINGS_COLUMNS);
        this._addItemsBefore(this._volumeOutput.quickSettingsItems,
            sibling, N_QUICK_SETTINGS_COLUMNS);
        this._addItemsBefore(this._volumeInput.quickSettingsItems,
            sibling, N_QUICK_SETTINGS_COLUMNS);
        this._addItemsBefore(this._brightness.quickSettingsItems,
            sibling, N_QUICK_SETTINGS_COLUMNS);

        this._addItemsBefore(this._camera.quickSettingsItems, sibling);
        this._addItemsBefore(this._remoteAccess.quickSettingsItems, sibling);
        this._addItemsBefore(this._thunderbolt.quickSettingsItems, sibling);
        this._addItemsBefore(this._location.quickSettingsItems, sibling);
        if (this._network)
            this._addItemsBefore(this._network.quickSettingsItems, sibling);
        if (this._bluetooth)
            this._addItemsBefore(this._bluetooth.quickSettingsItems, sibling);
        this._addItemsBefore(this._powerProfiles.quickSettingsItems, sibling);
        this._addItemsBefore(this._nightLight.quickSettingsItems, sibling);
        this._addItemsBefore(this._darkMode.quickSettingsItems, sibling);
        this._addItemsBefore(this._screenshot.quickSettingsItems, sibling);
        this._addItemsBefore(this._backlight.quickSettingsItems, sibling);
        this._addItemsBefore(this._rfkill.quickSettingsItems, sibling);
        this._addItemsBefore(this._autoRotate.quickSettingsItems, sibling);
        this._addItemsBefore(this._unsafeMode.quickSettingsItems, sibling);

        // append background apps
        this._backgroundApps.quickSettingsItems.forEach(
            item => this.menu.addItem(item, N_QUICK_SETTINGS_COLUMNS));
    }

    _addItemsBefore(items, sibling, colSpan = 1) {
        items.forEach(item => this.menu.insertItemBefore(item, sibling, colSpan));
    }

    /**
     * Insert indicator and quick settings items at
     * appropriate positions
     *
     * @param {SystemIndicator} indicator
     * @param {number=} colSpan
     */
    addExternalIndicator(indicator, colSpan = 1) {
        // Insert before first non-privacy indicator if it exists
        let sibling = this._brightness ?? null;
        this._indicators.insert_child_below(indicator, sibling);

        // Insert before background apps if it exists
        sibling = this._backgroundApps?.quickSettingsItems?.at(-1) ?? null;
        this._addItemsBefore(indicator.quickSettingsItems, sibling, colSpan);
    }
});

const PANEL_ITEM_IMPLEMENTATIONS = {
    'activities': ActivitiesButton,
    'quickSettings': QuickSettings,
    'dateMenu': DateMenuButton,
    'a11y': ATIndicator,
    'keyboard': InputSourceIndicator,
    'dwellClick': DwellClickIndicator,
    'screenRecording': ScreenRecordingIndicator,
    'screenSharing': ScreenSharingIndicator,
    'startMenu': StartMenuButton,
    'taskbar': TaskbarButton,
    'netSpeed': NetSpeedIndicator,
    'removableDrives': RemovableDrivesIndicator,
    'trayOverflow': TrayOverflowIndicator,
    'showDesktop': ShowDesktopButton,
};

// Tells whether any window of the active workspace is close to the panel.
// Adapted from proximity.js of the Dash to Panel extension
// (https://github.com/home-sweet-gnome/dash-to-panel), GPL-2.0-or-later.
class PanelProximity {
    constructor(panel, callback) {
        this._panel = panel;
        this._callback = callback;
        this._near = false;
        this._enabled = false;
        this._timeoutId = 0;
        this._updatePending = false;
        this._focusActor = null;

        panel.connect('destroy', () => {
            this._callback = () => {};
            this.disable();
        });
    }

    enable() {
        if (this._enabled)
            return;
        this._enabled = true;

        global.window_manager.connectObject(
            'switch-workspace', () => this._queueUpdate(), this);
        global.display.connectObject(
            'restacked', () => this._queueUpdate(),
            'notify::focus-window', () => this._onFocusChanged(),
            'workareas-changed', () => this._queueUpdate(),
            this);
        Main.overview.connectObject('hidden', () => this._queueUpdate(), this);

        this._onFocusChanged();
    }

    disable() {
        if (!this._enabled)
            return;
        this._enabled = false;

        global.window_manager.disconnectObject(this);
        global.display.disconnectObject(this);
        Main.overview.disconnectObject(this);
        this._focusActor?.disconnectObject(this);
        this._focusActor = null;

        if (this._timeoutId)
            GLib.source_remove(this._timeoutId);
        this._timeoutId = 0;
        this._updatePending = false;

        if (this._near) {
            this._near = false;
            this._callback(false);
        }
    }

    _onFocusChanged() {
        this._focusActor?.disconnectObject(this);
        this._focusActor = global.display.focus_window?.get_compositor_private() ?? null;
        this._focusActor?.connectObject(
            'notify::allocation', () => this._queueUpdate(),
            'destroy', () => (this._focusActor = null),
            this);

        this._queueUpdate();
    }

    _queueUpdate() {
        if (this._timeoutId) {
            this._updatePending = true;
            return;
        }

        this._update();

        this._timeoutId = GLib.timeout_add_once(GLib.PRIORITY_DEFAULT, PROXIMITY_UPDATE_INTERVAL, () => {
            this._timeoutId = 0;
            if (this._updatePending) {
                this._updatePending = false;
                this._queueUpdate();
            }
        });
        GLib.Source.set_name_by_id(this._timeoutId, '[gnome-shell] PanelProximity');
    }

    _update() {
        const near = this._isWindowNear();
        if (near === this._near)
            return;

        this._near = near;
        this._callback(near);
    }

    _isWindowNear() {
        const {primaryMonitor: monitor, panelBox} = Main.layoutManager;
        if (!monitor)
            return false;

        const {scaleFactor} = St.ThemeContext.get_for_stage(global.stage);
        const distance = PROXIMITY_DISTANCE * scaleFactor;
        const height = Math.round(panelBox.height) + distance;
        const rect = new Mtk.Rectangle({
            x: monitor.x,
            y: monitor.y + monitor.height - height,
            width: monitor.width,
            height,
        });

        const workspace = global.workspace_manager.get_active_workspace();
        return workspace.list_windows().some(window => {
            const type = window.get_window_type();
            if (window.minimized ||
                type === Meta.WindowType.DESKTOP ||
                type > Meta.WindowType.SPLASHSCREEN)
                return false;

            const [overlap] = window.get_frame_rect().intersect(rect);
            return overlap;
        });
    }
}

class PanelContextMenu extends PopupMenu.PopupMenu {
    constructor(panel) {
        super(Main.layoutManager.dummyCursor, 0, St.Side.BOTTOM);

        this._panel = panel;
        this.actor.add_style_class_name('panel-context-menu');
        this.enableBlur();

        this._addAppItem(_('Terminal'),
            ['org.gnome.Terminal.desktop', 'org.gnome.Console.desktop', 'org.gnome.Ptyxis.desktop']);
        this._addAppItem(_('System Monitor'), ['org.gnome.SystemMonitor.desktop']);
        this._addAppItem(_('Files'), ['org.gnome.Nautilus.desktop']);
        this.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());
        this._addAppItem(_('Settings'), ['org.gnome.Settings.desktop']);
        this.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());
        this._showDesktopItem = this.addAction(_('Show Desktop'),
            () => this._panel.statusArea.showDesktop?.toggleDesktop());

        Main.uiGroup.add_child(this.actor);
        this.actor.hide();
    }

    _addAppItem(title, appIds) {
        const item = this.addAction(title, () => {
            const app = this._lookupApp(appIds);
            if (app?.can_open_new_window() && app.state === Shell.AppState.RUNNING)
                app.open_new_window(-1);
            else
                app?.activate();
            Main.overview.hide();
        });
        this.connect('open-state-changed', (menu, open) => {
            if (open)
                item.visible = this._lookupApp(appIds) !== null;
        });
    }

    _lookupApp(appIds) {
        const appSystem = Shell.AppSystem.get_default();
        for (const id of appIds) {
            const app = appSystem.lookup_app(id);
            if (app)
                return app;
        }
        return null;
    }

    openAt(x, y) {
        this._showDesktopItem.label.text = this._panel.statusArea.showDesktop?.canRestore
            ? _('Restore Windows') : _('Show Desktop');
        Main.layoutManager.setDummyCursorGeometry(x, y, 0, 0);
        this.open();
    }
}

export class Panel extends St.Widget {
    static {
        GObject.registerClass(this);

        const bindingPool = this.get_binding_pool();

        bindingPool.install_closure(
            'unfocus', Clutter.KEY_Escape, 0,
            () => {
                global.display.focus_default_window(Clutter.CURRENT_TIME);
                return Clutter.EVENT_STOP;
            }
        );
    }

    _init() {
        super._init({
            name: 'panel',
            reactive: true,
        });

        this.set_offscreen_redirect(Clutter.OffscreenRedirect.ALWAYS);

        this._sessionStyle = null;

        this.statusArea = {};

        this._delegate = this;

        this.menuManager = new PopupMenu.PopupMenuManager(this);

        this._contextMenu = null;
        this._color = new PanelColor(this, () => this._updateBackdrop());
        this._backdrop = new BlurBackdrop({
            sources: [Main.layoutManager._backgroundGroup],
            blurRadius: BACKDROP_BLUR_RADIUS,
            cornerRadius: BACKDROP_CORNER_RADIUS,
            tintClass: 'panel-tint',
        });
        this._backdrop.hide();
        this.add_child(this._backdrop);
        this._shellSettings = new Gio.Settings({schema_id: 'org.gnome.shell'});
        this._shellSettings.connectObject('changed::blur-effects',
            () => this._updateBackdrop(), this);
        Main.overview.connectObject(
            'showing', () => this._updateBackdrop(),
            'hidden', () => this._updateBackdrop(), this);
        Main.layoutManager.panelBox.connectObject('notify::allocation',
            () => this._backdrop.updateOffset(), this);
        this._proximity = new PanelProximity(this, near => {
            if (near)
                this.add_style_class_name('window-near');
            else
                this.remove_style_class_name('window-near');
        });

        this._leftBox = new St.BoxLayout({name: 'panelLeft'});
        this.add_child(this._leftBox);
        this._centerBox = new St.BoxLayout({name: 'panelCenter'});
        this.add_child(this._centerBox);
        this._rightBox = new St.BoxLayout({name: 'panelRight'});
        this.add_child(this._rightBox);

        this._clickGesture = new Clutter.ClickGesture({
            recognize_on_press: true,
            required_button: Clutter.BUTTON_PRIMARY,
        });
        this._clickGesture.connect(
            'recognize', this._onWindowDragGestureRecognize.bind(this));
        this.add_action_full(
            'window-drag', Clutter.EventPhase.TARGET, this._clickGesture);

        this._contextMenuGesture = new Clutter.ClickGesture({
            recognize_on_press: true,
            required_button: Clutter.BUTTON_SECONDARY,
        });
        this._contextMenuGesture.connect(
            'recognize', () => this._openContextMenu());
        this.add_action_full(
            'context-menu', Clutter.EventPhase.TARGET, this._contextMenuGesture);

        Main.overview.connectObject('showing',
            () => this.add_style_pseudo_class('overview'),
            this);
        Main.overview.connectObject('hiding',
            () => this.remove_style_pseudo_class('overview'),
            this);

        Main.layoutManager.panelBox.add_child(this);
        Main.ctrlAltTabManager.addGroup(this,
            _('Top Bar'), 'shell-focus-top-bar-symbolic',
            {sortGroup: CtrlAltTab.SortGroup.TOP});

        Main.sessionMode.connectObject('updated',
            this._updatePanel.bind(this),
            this);

        global.display.connectObject('workareas-changed',
            () => this.queue_relayout(),
            this);
        this._updatePanel();
    }

    vfunc_get_preferred_width(_forHeight) {
        const primaryMonitor = Main.layoutManager.primaryMonitor;

        if (primaryMonitor)
            return [0, primaryMonitor.width];

        return [0,  0];
    }

    // The end box always gets the space it asks for, the start box (which
    // holds the taskbar) shrinks when there is not enough room for both.
    _allocateBottomPanel(box) {
        const [allocWidth, allocHeight] = box.get_size();
        const rtl = this.get_text_direction() === Clutter.TextDirection.RTL;

        const backdropBox = new Clutter.ActorBox();
        backdropBox.set_size(allocWidth, allocHeight);
        this._backdrop.allocate(backdropBox);

        const allocateBox = (actor, start, end) => {
            const childBox = new Clutter.ActorBox();
            childBox.x1 = rtl ? allocWidth - end : start;
            childBox.x2 = rtl ? allocWidth - start : end;
            childBox.y1 = 0;
            childBox.y2 = allocHeight;
            actor.allocate(childBox);
        };

        const [, leftWidth] = this._leftBox.get_preferred_width(-1);
        const [, centerWidth] = this._centerBox.get_preferred_width(-1);
        const [, rightWidth] = this._rightBox.get_preferred_width(-1);

        const rightStart = Math.max(allocWidth - rightWidth, 0);
        const centerStart = Math.max(rightStart - centerWidth, 0);

        allocateBox(this._leftBox, 0, Math.min(leftWidth, centerStart));
        allocateBox(this._centerBox, centerStart, rightStart);
        allocateBox(this._rightBox, rightStart, allocWidth);
    }

    vfunc_allocate(box) {
        this.set_allocation(box);

        if (Main.layoutManager.panelSide === St.Side.BOTTOM) {
            this._allocateBottomPanel(box);
            return;
        }

        const allocWidth = box.x2 - box.x1;
        const allocHeight = box.y2 - box.y1;

        const [, leftNaturalWidth] = this._leftBox.get_preferred_width(-1);
        const [, centerNaturalWidth] = this._centerBox.get_preferred_width(-1);
        const [, rightNaturalWidth] = this._rightBox.get_preferred_width(-1);

        const centerWidth = centerNaturalWidth;

        // get workspace area and center date entry relative to it
        const monitor = Main.layoutManager.findMonitorForActor(this);
        let centerOffset = 0;
        if (monitor) {
            const workArea = Main.layoutManager.getWorkAreaForMonitor(monitor.index);
            centerOffset = 2 * (workArea.x - monitor.x) + workArea.width - monitor.width;
        }

        const sideWidth = Math.max(0, (allocWidth - centerWidth + centerOffset) / 2);

        const childBox = new Clutter.ActorBox();

        childBox.y1 = 0;
        childBox.y2 = allocHeight;
        if (this.get_text_direction() === Clutter.TextDirection.RTL) {
            childBox.x1 = Math.max(
                allocWidth - Math.min(Math.floor(sideWidth), leftNaturalWidth),
                0);
            childBox.x2 = allocWidth;
        } else {
            childBox.x1 = 0;
            childBox.x2 = Math.min(Math.floor(sideWidth), leftNaturalWidth);
        }
        this._leftBox.allocate(childBox);

        childBox.x1 = Math.ceil(sideWidth);
        childBox.y1 = 0;
        childBox.x2 = childBox.x1 + centerWidth;
        childBox.y2 = allocHeight;
        this._centerBox.allocate(childBox);

        childBox.y1 = 0;
        childBox.y2 = allocHeight;
        if (this.get_text_direction() === Clutter.TextDirection.RTL) {
            childBox.x1 = 0;
            childBox.x2 = Math.min(Math.floor(sideWidth), rightNaturalWidth);
        } else {
            childBox.x1 = Math.max(
                allocWidth - Math.min(Math.floor(sideWidth), rightNaturalWidth),
                0);
            childBox.x2 = allocWidth;
        }
        this._rightBox.allocate(childBox);
    }

    _onWindowDragGestureRecognize() {
        if (Main.modalCount > 0)
            return;

        const event = this._clickGesture.get_point_event(0);
        const backend = global.stage.get_context().get_backend();
        const sprite = backend.get_sprite(global.stage, event);

        const coords = this._clickGesture.get_coords_abs();
        const dragWindow = this._getDraggableWindowForPosition(coords.x);

        if (!dragWindow)
            return;

        dragWindow.begin_grab_op(
            Meta.GrabOp.MOVING,
            sprite,
            event.get_time(),
            coords);
    }

    _openContextMenu() {
        if (Main.modalCount > 0 ||
            Main.layoutManager.panelSide !== St.Side.BOTTOM)
            return;

        if (!this._contextMenu) {
            this._contextMenu = new PanelContextMenu(this);
            this.menuManager.addMenu(this._contextMenu);
        }

        const {x, y} = this._contextMenuGesture.get_coords_abs();
        this._contextMenu.openAt(x, y);
    }

    // Whether x is in the free space next to the taskbar
    _isAfterTaskbar(x) {
        const {taskbar} = this.statusArea;
        if (!taskbar || Main.layoutManager.panelSide !== St.Side.BOTTOM)
            return false;

        return this.get_text_direction() === Clutter.TextDirection.RTL
            ? x > this._centerBox.allocation.x2 && x < this._leftBox.allocation.x1
            : x > this._leftBox.allocation.x2 && x < this._centerBox.allocation.x1;
    }

    handleDragOver(source, _actor, x, _y, _time) {
        if (source === Main.xdndHandler) {
            // Let files be dragged to a window that is not visible
            if (Main.layoutManager.panelSide === St.Side.BOTTOM &&
                Main.overview.shouldToggleByCornerOrButton())
                Main.overview.show();
        } else if (this._isAfterTaskbar(x)) {
            return this.statusArea.taskbar.handleDragOverEnd(source);
        }

        return DND.DragMotionResult.CONTINUE;
    }

    acceptDrop(source, _actor, x, _y, _time) {
        return this._isAfterTaskbar(x) &&
            this.statusArea.taskbar.acceptDrop(source);
    }

    _toggleMenu(indicator) {
        if (!indicator || !indicator.mapped)
            return; // menu not supported by current session mode

        const menu = indicator.menu;
        if (!indicator.reactive)
            return;

        menu.toggle();
        if (menu.isOpen)
            menu.actor.navigate_focus(null, St.DirectionType.TAB_FORWARD, false);
    }

    _closeMenu(indicator) {
        if (!indicator || !indicator.mapped)
            return; // menu not supported by current session mode

        if (!indicator.reactive)
            return;

        indicator.menu.close();
    }

    toggleCalendar() {
        this._toggleMenu(this.statusArea.dateMenu);
    }

    toggleQuickSettings() {
        this._toggleMenu(this.statusArea.quickSettings);
    }

    closeCalendar() {
        this._closeMenu(this.statusArea.dateMenu);
    }

    closeQuickSettings() {
        this._closeMenu(this.statusArea.quickSettings);
    }

    set boxOpacity(value) {
        const isReactive = value > 0;

        this._leftBox.opacity = value;
        this._leftBox.reactive = isReactive;
        this._centerBox.opacity = value;
        this._centerBox.reactive = isReactive;
        this._rightBox.opacity = value;
        this._rightBox.reactive = isReactive;
    }

    get boxOpacity() {
        return this._leftBox.opacity;
    }

    _updatePanel() {
        const panel = Main.sessionMode.panel;
        this._hideIndicators();
        this._updateBox(panel.left, this._leftBox);
        this._updateBox(panel.center, this._centerBox);
        this._updateBox(panel.right, this._rightBox);
        this._updateSide();

        if (panel.left.includes('dateMenu'))
            Main.messageTray.bannerAlignment = Clutter.ActorAlign.START;
        else if (panel.right.includes('dateMenu'))
            Main.messageTray.bannerAlignment = Clutter.ActorAlign.END;
        // Default to center if there is no dateMenu
        else
            Main.messageTray.bannerAlignment = Clutter.ActorAlign.CENTER;

        if (this._sessionStyle)
            this.remove_style_class_name(this._sessionStyle);

        this._sessionStyle = Main.sessionMode.panelStyle;
        if (this._sessionStyle)
            this.add_style_class_name(this._sessionStyle);
    }

    // Only the wallpaper can be below the panel, unless it has the color of a
    // window. The overview has a background of its own.
    _updateBackdrop() {
        this._backdrop.visible = Main.layoutManager.panelSide === St.Side.BOTTOM &&
            this._shellSettings.get_boolean('blur-effects') &&
            !this._color.active && !Main.overview.visible;
        if (this._backdrop.visible)
            this.add_style_class_name('blurred');
        else
            this.remove_style_class_name('blurred');
    }

    _updateSide() {
        const {panelSide} = Main.layoutManager;

        if (panelSide === St.Side.BOTTOM) {
            this.add_style_class_name('bottom');
            this._proximity.enable();
            this._color.enable();
        } else {
            this.remove_style_class_name('bottom');
            this._proximity.disable();
            this._color.disable();
            this._contextMenu?.close({animate: false});
        }

        this._updateBackdrop();

        for (const role in this.statusArea)
            this._updateMenuSide(this.statusArea[role].menu);
        this.queue_relayout();
    }

    _updateMenuSide(menu) {
        if (menu instanceof PopupMenu.PopupMenu) {
            menu.setArrowSide(Main.layoutManager.panelSide);
            menu.enableBlur();
        }
    }

    _hideIndicators() {
        for (const role in PANEL_ITEM_IMPLEMENTATIONS) {
            const indicator = this.statusArea[role];
            if (!indicator)
                continue;
            indicator.container.hide();
        }
    }

    _ensureIndicator(role) {
        let indicator = this.statusArea[role];
        if (!indicator) {
            const constructor = PANEL_ITEM_IMPLEMENTATIONS[role];
            if (!constructor) {
                // This icon is not implemented (this is a bug)
                return null;
            }
            indicator = new constructor(this);
            this.statusArea[role] = indicator;
        }
        return indicator;
    }

    _updateBox(elements, box) {
        const nChildren = box.get_n_children();

        for (let i = 0; i < elements.length; i++) {
            const role = elements[i];
            const indicator = this._ensureIndicator(role);
            if (indicator == null)
                continue;

            this._addToPanelBox(role, indicator, i + nChildren, box);
        }
    }

    _addToPanelBox(role, indicator, position, box) {
        const container = indicator.container;
        container.show();

        const parent = container.get_parent();
        if (parent)
            parent.remove_child(container);


        box.insert_child_at_index(container, position);
        this.statusArea[role] = indicator;
        const destroyId = indicator.connect('destroy', emitter => {
            delete this.statusArea[role];
            emitter.disconnect(destroyId);
        });
        indicator.connect('menu-set', this._onMenuSet.bind(this));
        this._onMenuSet(indicator);
    }

    addToStatusArea(role, indicator, position, box) {
        if (this.statusArea[role])
            throw new Error(`Extension point conflict: there is already a status indicator for role ${role}`);

        if (!(indicator instanceof PanelMenu.Button))
            throw new TypeError('Status indicator must be an instance of PanelMenu.Button');

        position ??= 0;
        const boxes = {
            left: this._leftBox,
            center: this._centerBox,
            right: this._rightBox,
        };
        const boxContainer = boxes[box] || this._rightBox;
        this.statusArea[role] = indicator;
        this._addToPanelBox(role, indicator, position, boxContainer);
        return indicator;
    }

    _onMenuSet(indicator) {
        if (!indicator.menu || indicator.menu._openChangedConnected)
            return;

        this.menuManager.addMenu(indicator.menu);
        this._updateMenuSide(indicator.menu);

        indicator.menu._openChangedConnected = true;
        indicator.menu.connectObject('open-state-changed',
            (menu, isOpen) => {
                let boxAlignment;
                if (this._leftBox.contains(indicator.container))
                    boxAlignment = Clutter.ActorAlign.START;
                else if (this._centerBox.contains(indicator.container))
                    boxAlignment = Clutter.ActorAlign.CENTER;
                else if (this._rightBox.contains(indicator.container))
                    boxAlignment = Clutter.ActorAlign.END;

                if (boxAlignment === Main.messageTray.bannerAlignment)
                    Main.messageTray.bannerBlocked = isOpen;
            }, this);
    }

    _getDraggableWindowForPosition(stageX) {
        const workspaceManager = global.workspace_manager;
        const windows = workspaceManager.get_active_workspace().list_windows();
        const allWindowsByStacking =
            global.display.sort_windows_by_stacking(windows).reverse();

        return allWindowsByStacking.find(metaWindow => {
            const rect = metaWindow.get_frame_rect();
            return metaWindow.is_on_primary_monitor() &&
                   metaWindow.showing_on_its_workspace() &&
                   metaWindow.get_window_type() !== Meta.WindowType.DESKTOP &&
                   metaWindow.maximized_vertically &&
                   stageX > rect.x && stageX < rect.x + rect.width;
        });
    }
}
