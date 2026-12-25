// Adapted from ArcMenu, https://gitlab.com/arcmenu/ArcMenu
// Copyright (C) Andrew Zaech and the ArcMenu contributors
// SPDX-License-Identifier: GPL-2.0-or-later

import Clutter from 'gi://Clutter';
import Cogl from 'gi://Cogl';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import GObject from 'gi://GObject';
import Shell from 'gi://Shell';
import St from 'gi://St';

import * as BoxPointer from '../boxpointer.js';
import * as Main from '../main.js';
import * as PopupMenu from '../popupMenu.js';
import * as Screenshot from '../screenshot.js';
import * as ShellEntry from '../shellEntry.js';
import {Grid} from './grid.js';
import {
    AppButtonItem, AppItem, ButtonItem, DisplayType,
    NavigationItem, PinnedAppItem, PowerButtonItem, UserItem
} from './items.js';
import {MenuManager} from './menus.js';
import {SearchResults} from './search.js';
import {ensureActorVisibleInScrollView} from '../../misc/animationUtils.js';
import * as ParentalControlsManager from '../../misc/parentalControlsManager.js';
import * as SystemActions from '../../misc/systemActions.js';

const COLUMNS = 5;
const BUTTON_BACK = 8;
const ENTRY_ICON_SIZE = 16;
const SHORTCUT_APPS = [
    'org.gnome.Nautilus.desktop',
    'org.gnome.Settings.desktop',
    'org.gnome.Terminal.desktop',
];

const TOOLTIP_DELAY = 750;
const TOOLTIP_SHOW_TIME = 150;
const TOOLTIP_GAP = 5;

const DIM_BRIGHTNESS = -0.4;
const DIM_TIME = 150;

/** @enum {number} */
const Page = {
    PINNED: 0,
    ALL_APPS: 1,
    SEARCH: 2,
};

/**
 * @param {string} text - the entered text
 * @returns {string[]} list of search terms
 */
function getTerms(text) {
    return text.trim().split(/\s+/).filter(t => t);
}

/**
 * A dialog on top of the list of all apps that allows jumping to a letter
 */
class LetterMenu extends PopupMenu.PopupMenu {
    constructor(view) {
        // Used for centering the dialog in the start menu
        const anchor = new St.Widget({width: 0, height: 0});
        Main.uiGroup.add_child(anchor);

        super(anchor, 0.5, St.Side.TOP);

        this._view = view;
        this._anchor = anchor;

        this.actor.add_style_class_name('start-menu start-menu-popup start-menu-letters');
        Main.uiGroup.add_child(this.actor);
        this.actor.hide();

        this._grid = new St.Widget({
            style_class: 'start-menu-letters-grid',
            layout_manager: new Clutter.GridLayout(),
            x_align: Clutter.ActorAlign.CENTER,
        });
        this._grid.layout_manager.hookup_style(this._grid);
        this.box.add_child(this._grid);
    }

    isEmpty() {
        return this._grid.get_n_children() === 0;
    }

    setHeaders(headers) {
        this._grid.destroy_all_children();

        const columns = Math.clamp(Math.ceil(Math.sqrt(headers.size)), 2, 8);
        let index = 0;
        for (const [letter, header] of headers) {
            const button = new St.Button({
                style_class: 'start-menu-letter-button',
                label: letter,
                can_focus: true,
            });
            button.connect('clicked', () => {
                this.close(BoxPointer.PopupAnimation.FULL);
                this._view.scrollToHeader(header);
            });
            this._grid.layout_manager.attach(button,
                index % columns, Math.floor(index / columns), 1, 1);
            index++;
        }
    }

    open(animate) {
        const extents = this._view.get_transformed_extents();
        const [, , , height] = this.actor.get_preferred_size();
        this._anchor.set_position(
            Math.round(extents.origin.x + extents.size.width / 2),
            Math.round(extents.origin.y + (extents.size.height - height) / 2));

        super.open(animate);
    }

    destroy() {
        super.destroy();
        this._anchor?.destroy();
        this._anchor = null;
    }
}

export const StartMenuView = GObject.registerClass({
    Signals: {'close-requested': {}},
}, class StartMenuView extends St.BoxLayout {
    _init(pinnedApps, newApps) {
        super._init({
            style_class: 'start-menu-view',
            orientation: Clutter.Orientation.VERTICAL,
            reactive: true,
            x_expand: true,
            y_expand: true,
        });

        this.pinnedApps = pinnedApps;
        this.newApps = newApps;
        this.contextMenuManager = new MenuManager(this);

        this._page = Page.PINNED;
        this._appsStale = true;
        this._shortcutsStale = false;
        this._activeItem = null;
        this._hoveredItem = null;
        this._hoverBlocked = false;
        this._tooltipId = 0;
        this._letterHeaders = new Map();

        this._createTooltip();
        this._createEntry();
        this._createPages();
        this._createFooter();

        this._letterMenu = new LetterMenu(this);
        this._letterMenu.connect('open-state-changed',
            (_menu, open) => this._setDimmed(open));
        this.contextMenuManager.addMenu(this._letterMenu);

        this.connect('key-press-event', (_actor, event) => this._onKeyPress(event));
        this.connect('captured-event', (_actor, event) => {
            if (event.type() === Clutter.EventType.MOTION)
                this._unblockHover();
            return Clutter.EVENT_PROPAGATE;
        });
        this.connect('button-press-event', (_actor, event) => {
            if (event.get_button() !== BUTTON_BACK || this._page !== Page.ALL_APPS)
                return Clutter.EVENT_PROPAGATE;

            this._showPinnedApps();
            return Clutter.EVENT_STOP;
        });

        this.pinnedApps.connectObject('changed',
            () => this._syncPinnedApps(), this);
        Shell.AppSystem.get_default().connectObject('installed-changed',
            () => this._onAppsChanged(), this);
        ParentalControlsManager.getDefault().connectObject('app-filter-changed',
            () => this._onAppsChanged(), this);

        this._syncPinnedApps();
        this._showPinnedApps();

        this.connect('destroy', () => this._onDestroy());
    }

    _onDestroy() {
        this._clearTooltipTimeout();
        this._tooltip.destroy();
        this._letterMenu.destroy();

        // Pages that aren't shown don't have a parent
        [this._pinnedGrid, this._appsList, this._searchResults].forEach(page => {
            if (!page.get_parent())
                page.destroy();
        });
    }

    _createEntry() {
        this._entry = new St.Entry({
            style_class: 'start-menu-entry',
            hint_text: _('Search…'),
            can_focus: true,
            track_hover: true,
            x_expand: true,
        });
        ShellEntry.addContextMenu(this._entry);
        this.add_child(this._entry);

        this._entry.set_primary_icon(new St.Icon({
            icon_name: 'edit-find-symbolic',
            icon_size: ENTRY_ICON_SIZE,
        }));
        this._clearIcon = new St.Icon({
            icon_name: 'edit-clear-symbolic',
            icon_size: ENTRY_ICON_SIZE,
        });
        this._entry.connect('secondary-icon-clicked', () => this.clearSearch());

        const text = this._entry.clutter_text;
        text.connect('text-changed', () => this._onTextChanged());
        // Unlike the key press, this is in order with text that is
        // still being processed by the input method
        text.connect('activate', () => {
            if (this.searchActive)
                this._searchResults.activateDefault();
        });
        text.connect('key-focus-in', () => {
            this._searchResults.highlightDefault(true);
        });

        this._entry.connect('captured-event', (_actor, event) => {
            if (event.type() !== Clutter.EventType.KEY_PRESS)
                return Clutter.EVENT_PROPAGATE;
            return this._onEntryKeyPress(event);
        });
    }

    _createPages() {
        this._allAppsRow = this._createNavigationRow(_('Pinned'), _('All Apps'),
            'go-next-symbolic', () => this._showAllApps());
        this.add_child(this._allAppsRow);

        this._backRow = this._createNavigationRow(_('All Apps'), _('Back'),
            'go-previous-symbolic', () => this._showPinnedApps());
        this.add_child(this._backRow);

        this._pageBox = new St.BoxLayout({
            style_class: 'start-menu-page',
            orientation: Clutter.Orientation.VERTICAL,
            x_expand: true,
            y_expand: true,
        });
        this._scrollView = new St.ScrollView({
            style_class: 'start-menu-scroll-view',
            overlay_scrollbars: true,
            hscrollbar_policy: St.PolicyType.NEVER,
            x_expand: true,
            y_expand: true,
            child: this._pageBox,
        });
        this.add_child(this._scrollView);

        this._pinnedGrid = new Grid(COLUMNS);
        this._pinnedGrid.connect('order-changed', () => {
            this.pinnedApps.reorder(
                this._pinnedGrid.get_children().map(item => item.app.get_id()));
        });
        this._appsList = new St.BoxLayout({
            style_class: 'start-menu-apps-list',
            orientation: Clutter.Orientation.VERTICAL,
            x_expand: true,
        });
        this._searchResults = new SearchResults(this, COLUMNS);
    }

    _createNavigationRow(title, buttonLabel, icon, callback) {
        const row = new St.BoxLayout({
            style_class: 'start-menu-navigation-row',
            x_expand: true,
            y_expand: false,
        });
        row.add_child(new St.Label({
            text: title,
            style_class: 'start-menu-title',
            x_expand: true,
            y_align: Clutter.ActorAlign.CENTER,
        }));
        row.add_child(new NavigationItem(this, buttonLabel, icon, () => {
            callback();
            this.grab_key_focus();
        }));
        return row;
    }

    _createFooter() {
        const footer = new St.BoxLayout({
            style_class: 'start-menu-footer',
            x_expand: true,
            // Don't inherit the property from children
            y_expand: false,
        });
        this.add_child(footer);

        footer.add_child(new UserItem(this,
            () => this._openSettings('gnome-users-panel.desktop')));
        footer.add_child(new St.Widget({x_expand: true}));

        this._shortcutsBox = new St.BoxLayout({style_class: 'start-menu-shortcuts'});
        footer.add_child(this._shortcutsBox);
        this._syncShortcuts();
    }

    _syncShortcuts() {
        this._shortcutsStale = false;
        this._shortcutsBox.destroy_all_children();

        const downloads = GLib.get_user_special_dir(GLib.UserDirectory.DIRECTORY_DOWNLOAD);
        if (downloads) {
            this._shortcutsBox.add_child(new ButtonItem(this,
                GLib.path_get_basename(downloads), 'folder-download-symbolic',
                event => this._openFolder(downloads, event)));
        }

        const appSystem = Shell.AppSystem.get_default();
        for (const id of SHORTCUT_APPS) {
            const app = appSystem.lookup_app(id);
            if (app)
                this._shortcutsBox.add_child(new AppButtonItem(this, app));
        }

        this._shortcutsBox.add_child(new ButtonItem(this,
            _('Menu Settings'), 'preferences-desktop-apps-symbolic',
            () => this._openSettings('gnome-applications-panel.desktop')));
        this._shortcutsBox.add_child(new PowerButtonItem(this));
    }

    _openSettings(panelId) {
        const app = Shell.AppSystem.get_default().lookup_app(panelId);
        if (!app) {
            log(`Settings panel for desktop file ${panelId} could not be loaded!`);
            return;
        }

        Main.overview.hide();
        app.activate();
    }

    _openFolder(path, event) {
        Main.overview.hide();

        const context = global.create_app_launch_context(event?.get_time() ?? 0, -1);
        Gio.AppInfo.launch_default_for_uri_async(
            Gio.File.new_for_path(path).get_uri(), context, null, (o, res) => {
                try {
                    Gio.AppInfo.launch_default_for_uri_finish(res);
                } catch (e) {
                    Main.notifyError(_('Failed to open folder'), e.message);
                }
            });
    }

    activateSystemAction(id) {
        // SystemActions waits for the overview to hide before opening the
        // screenshot UI, but we may not be in the overview
        if (id === 'open-screenshot-ui' && !Main.overview.visible)
            Screenshot.showScreenshotUI();
        else
            SystemActions.getDefault().activateAction(id);
    }

    closeMenu() {
        this.emit('close-requested');
    }

    // Prepare for being shown
    reset() {
        this._syncStale();
        this._entry.text = '';
        this._showPinnedApps();
        this._blockHover();
    }

    // Called when the menu was closed
    menuClosed() {
        this.hideTooltip();
        this.contextMenuManager.activeMenu?.close(BoxPointer.PopupAnimation.FULL);
    }

    get searchActive() {
        return this._entry.text !== '';
    }

    clearSearch() {
        this._entry.text = '';
        this.grab_key_focus();
    }

    _onAppsChanged() {
        this._appsStale = true;
        this._shortcutsStale = true;
        this._syncPinnedApps();

        // Don't pull items away while the menu is in use
        if (!this.mapped)
            this._syncStale();
    }

    _syncStale() {
        if (this._shortcutsStale)
            this._syncShortcuts();
    }

    _setPage(page) {
        const [content, fadeClass] = {
            [Page.PINNED]: [this._pinnedGrid, 'vfade'],
            [Page.ALL_APPS]: [this._appsList, 'small-vfade'],
            [Page.SEARCH]: [this._searchResults, 'vfade'],
        }[page];

        this._page = page;
        this._allAppsRow.visible = page === Page.PINNED;
        this._backRow.visible = page === Page.ALL_APPS;

        if (content.get_parent() !== this._pageBox) {
            this._pageBox.remove_all_children();
            this._pageBox.add_child(content);
        }

        this._scrollView.style_class = `start-menu-scroll-view ${fadeClass}`;
        this._scrollView.vadjustment.remove_transition('value');
        this._scrollView.vadjustment.value = 0;
        this._setActiveItem(null);
        this._blockHover();
        this.hideTooltip();
    }

    _showPinnedApps() {
        this._setPage(Page.PINNED);
    }

    _showAllApps() {
        if (this._appsStale)
            this._loadApps();
        this._setPage(Page.ALL_APPS);
    }

    _syncPinnedApps() {
        const apps = this.pinnedApps.getApps();
        const items = new Map(
            this._pinnedGrid.get_children().map(item => [item.app, item]));

        for (const [app, item] of items) {
            if (!apps.includes(app))
                item.destroy();
        }

        apps.forEach((app, index) => {
            let item = items.get(app);
            if (!item) {
                item = new PinnedAppItem(this, app);
                item.connect('drag-finished', () => this._syncPinnedApps());
                this._pinnedGrid.add_child(item);
            }
            if (this._pinnedGrid.get_child_at_index(index) !== item)
                this._pinnedGrid.set_child_at_index(item, index);
        });

        this._pinnedGrid.animateNextAllocation();
    }

    _loadApps() {
        this._appsStale = false;
        this._appsList.destroy_all_children();
        this._letterHeaders.clear();

        const appSystem = Shell.AppSystem.get_default();
        const parentalControlsManager = ParentalControlsManager.getDefault();
        const apps = appSystem.get_installed()
            .filter(info => {
                try {
                    info.get_id(); // catch invalid file encodings
                } catch {
                    return false;
                }
                return parentalControlsManager.shouldShowApp(info);
            })
            .map(info => appSystem.lookup_app(info.get_id()))
            .filter(app => app !== null)
            .sort((a, b) => a.get_name().localeCompare(b.get_name()));

        for (const app of apps) {
            const letter = String.fromCodePoint(app.get_name().codePointAt(0)).toUpperCase();
            if (!this._letterHeaders.has(letter)) {
                const header = this._createLetterHeader(letter);
                this._letterHeaders.set(letter, header);
                this._appsList.add_child(header);
            }
            this._appsList.add_child(new AppItem(this, app, DisplayType.LIST));
        }

        this._letterMenu.setHeaders(this._letterHeaders);
    }

    _createLetterHeader(letter) {
        const box = new St.BoxLayout({
            style_class: 'start-menu-letter-box',
            x_expand: true,
        });
        box.add_child(new St.Label({
            text: letter,
            y_align: Clutter.ActorAlign.CENTER,
        }));
        box.add_child(new St.Widget({
            style_class: 'start-menu-separator',
            x_expand: true,
            y_align: Clutter.ActorAlign.CENTER,
        }));

        const header = new St.Button({
            style_class: 'start-menu-letter-header',
            accessible_name: letter,
            child: box,
            x_expand: true,
        });
        header.connect('clicked', () => this._letterMenu.open(BoxPointer.PopupAnimation.FULL));
        return header;
    }

    scrollToHeader(header) {
        const {vadjustment} = this._scrollView;
        const [, , upper, , , pageSize] = vadjustment.get_values();
        const offset = this._scrollView.get_effect('fade')?.fade_margins.top ?? 0;
        const value = Math.clamp(header.allocation.y1 - offset, 0, upper - pageSize);

        this._blockHover();
        vadjustment.ease(value, {
            mode: Clutter.AnimationMode.EASE_OUT_QUAD,
            duration: 100,
        });
    }

    _setDimmed(dimmed) {
        const effectName = 'dim';
        if (!this.get_effect(effectName)) {
            this.add_effect_with_name(effectName,
                new Clutter.BrightnessContrastEffect({enabled: false}));
        }

        const level = 127 * (1 + (dimmed ? DIM_BRIGHTNESS : 0));
        this.get_effect(effectName).enabled = true;
        this.ease_property(`@effects.${effectName}.brightness`,
            new Cogl.Color({red: level, green: level, blue: level, alpha: 255}), {
                mode: Clutter.AnimationMode.LINEAR,
                duration: DIM_TIME,
                onComplete: () => (this.get_effect(effectName).enabled = dimmed),
            });
    }

    _onTextChanged() {
        const terms = getTerms(this._entry.text);

        this._entry.set_secondary_icon(this.searchActive ? this._clearIcon : null);

        if (this.searchActive) {
            if (this._page !== Page.SEARCH)
                this._setPage(Page.SEARCH);
            else
                this._scrollView.vadjustment.value = 0;
            this._blockHover();
        } else if (this._page === Page.SEARCH) {
            this._showPinnedApps();
        }

        this._searchResults.setTerms(terms);
    }

    _setActiveItem(item) {
        this._activeItem?.disconnectObject(this);
        this._activeItem = item;
        this._activeItem?.connectObject('destroy',
            () => (this._activeItem = null), this);
    }

    itemFocused(item) {
        this._setActiveItem(item);
        this._searchResults.highlightDefault(false);

        const event = Clutter.get_current_event();
        if (event?.type() === Clutter.EventType.KEY_PRESS &&
            this._scrollView.contains(item))
            ensureActorVisibleInScrollView(this._scrollView, item);
    }

    /*
     * The pointer moves the key focus to the item below it, like in other
     * menus. This must not happen when an item only ends up below the pointer
     * because the content changed.
     */
    _blockHover() {
        this._hoverBlocked = true;
    }

    _unblockHover() {
        if (!this._hoverBlocked)
            return;

        this._hoverBlocked = false;
        if (this._hoveredItem)
            this.itemHoverChanged(this._hoveredItem);
    }

    itemHoverChanged(item) {
        if (item.hover) {
            this._hoveredItem = item;
            if (this._hoverBlocked)
                return;

            item.grab_key_focus();
            this._queueTooltip(item);
        } else {
            if (this._hoveredItem === item)
                this._hoveredItem = null;

            this.hideTooltip();
            if (item.has_key_focus() && !this.contextMenuManager.activeMenu)
                this.grab_key_focus();
        }
    }

    vfunc_key_focus_in() {
        super.vfunc_key_focus_in();
        this._searchResults.highlightDefault(true);
    }

    _navigateFromStart(direction) {
        // Results are navigated starting from the one that is highlighted
        const {defaultResult} = this._searchResults;
        if (this._page === Page.SEARCH && defaultResult) {
            defaultResult.grab_key_focus();
            this.navigate_focus(defaultResult, direction, false);
            return;
        }

        const first = this._page === Page.PINNED
            ? this._pinnedGrid.get_first_child()
            : null;
        if (this._activeItem)
            this._activeItem.grab_key_focus();
        else if (first)
            first.grab_key_focus();
        else
            this._scrollView.navigate_focus(null, St.DirectionType.TAB_FORWARD, false);
    }

    _getDirection(symbol) {
        switch (symbol) {
        case Clutter.KEY_Tab:
            return St.DirectionType.TAB_FORWARD;
        case Clutter.KEY_ISO_Left_Tab:
            return St.DirectionType.TAB_BACKWARD;
        case Clutter.KEY_Up:
        case Clutter.KEY_KP_Up:
            return St.DirectionType.UP;
        case Clutter.KEY_Down:
        case Clutter.KEY_KP_Down:
            return St.DirectionType.DOWN;
        case Clutter.KEY_Left:
        case Clutter.KEY_KP_Left:
            return St.DirectionType.LEFT;
        case Clutter.KEY_Right:
        case Clutter.KEY_KP_Right:
            return St.DirectionType.RIGHT;
        default:
            return null;
        }
    }

    _onEntryKeyPress(event) {
        const symbol = event.get_key_symbol();
        const text = this._entry.clutter_text;

        const direction = this._getDirection(symbol);
        if (direction === null)
            return Clutter.EVENT_PROPAGATE;

        // Leave moving the cursor to the entry
        const rtl = this.get_text_direction() === Clutter.TextDirection.RTL;
        const forward = rtl ? St.DirectionType.LEFT : St.DirectionType.RIGHT;
        const backward = rtl ? St.DirectionType.RIGHT : St.DirectionType.LEFT;
        if (direction === backward ||
            (direction === forward && this.searchActive && text.cursor_position !== -1))
            return Clutter.EVENT_PROPAGATE;

        this._blockHover();
        this._navigateFromStart(direction);
        return Clutter.EVENT_STOP;
    }

    _onKeyPress(event) {
        this._blockHover();
        this.hideTooltip();

        if (this._entry.contains(global.stage.get_key_focus()))
            return Clutter.EVENT_PROPAGATE;

        const symbol = event.get_key_symbol();

        if (symbol === Clutter.KEY_BackSpace && this.searchActive) {
            this._entry.grab_key_focus();
            this._entry.text = [...this._entry.text].slice(0, -1).join('');
            return Clutter.EVENT_STOP;
        }

        if (!this.has_key_focus())
            return Clutter.EVENT_PROPAGATE;

        if ((symbol === Clutter.KEY_Return || symbol === Clutter.KEY_KP_Enter) &&
            this.searchActive) {
            this._searchResults.activateDefault();
            return Clutter.EVENT_STOP;
        }

        const direction = this._getDirection(symbol);
        if (direction === null)
            return this._startTyping(event);

        this._navigateFromStart(direction);
        return Clutter.EVENT_STOP;
    }

    // Text goes to the entry, even if that isn't focused
    _startTyping(event) {
        const state = event.get_state() & Clutter.ModifierType.MODIFIER_MASK &
            ~(Clutter.ModifierType.SHIFT_MASK | Clutter.ModifierType.LOCK_MASK |
              Clutter.ModifierType.MOD2_MASK | Clutter.ModifierType.MOD5_MASK);
        const unicode = event.get_key_unicode();
        if (state !== 0 || !unicode || !/[^\p{Cc}\s]/u.test(unicode))
            return Clutter.EVENT_PROPAGATE;

        const text = this._entry.clutter_text;
        text.grab_key_focus();
        text.set_selection(-1, -1);
        text.event(event, false);
        return Clutter.EVENT_STOP;
    }

    _createTooltip() {
        this._tooltip = new St.Label({
            style_class: 'start-menu-tooltip',
            visible: false,
        });
        this._tooltip.clutter_text.line_wrap = true;
        Main.uiGroup.add_child(this._tooltip);
        Shell.util_set_hidden_from_pick(this._tooltip, true);
    }

    _clearTooltipTimeout() {
        if (this._tooltipId)
            GLib.source_remove(this._tooltipId);
        this._tooltipId = 0;
    }

    _queueTooltip(item) {
        this._clearTooltipTimeout();
        this._tooltipId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, TOOLTIP_DELAY, () => {
            this._tooltipId = 0;
            if (this._hoveredItem === item && item.mapped)
                this._showTooltip(item);
            return GLib.SOURCE_REMOVE;
        });
    }

    _showTooltip(item) {
        const text = item.tooltipText;
        if (!text)
            return;

        this._tooltip.remove_all_transitions();
        this._tooltip.text = text;
        this._tooltip.opacity = 0;
        this._tooltip.show();
        Main.uiGroup.set_child_above_sibling(this._tooltip, null);

        const extents = item.get_transformed_extents();
        const [, , width, height] = this._tooltip.get_preferred_size();
        const monitor = Main.layoutManager.findMonitorForActor(item);

        let x = item.displayType === DisplayType.LIST
            ? extents.origin.x + TOOLTIP_GAP
            : extents.origin.x + (extents.size.width - width) / 2;
        let y = extents.origin.y + extents.size.height + TOOLTIP_GAP;

        // Keep the label on the screen, but not below the pointer
        x = Math.clamp(x, monitor.x + TOOLTIP_GAP,
            monitor.x + monitor.width - width - TOOLTIP_GAP);
        if (y + height > monitor.y + monitor.height - TOOLTIP_GAP)
            y = extents.origin.y - height - TOOLTIP_GAP;

        this._tooltip.set_position(Math.round(x), Math.round(y));
        this._tooltip.ease({
            opacity: 255,
            duration: TOOLTIP_SHOW_TIME,
            mode: Clutter.AnimationMode.EASE_OUT_QUAD,
        });
    }

    hideTooltip() {
        this._clearTooltipTimeout();
        if (!this._tooltip.visible)
            return;

        this._tooltip.ease({
            opacity: 0,
            duration: TOOLTIP_SHOW_TIME,
            mode: Clutter.AnimationMode.EASE_OUT_QUAD,
            onComplete: () => this._tooltip.hide(),
        });
    }
});
