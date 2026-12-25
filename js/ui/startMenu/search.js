// Adapted from ArcMenu, https://gitlab.com/arcmenu/ArcMenu
// Copyright (C) Andrew Zaech and the ArcMenu contributors
// SPDX-License-Identifier: GPL-2.0-or-later

import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import GObject from 'gi://GObject';
import Shell from 'gi://Shell';
import St from 'gi://St';

import {Spinner} from '../animation.js';
import {AppSearchProvider} from '../appDisplay.js';
import * as Main from '../main.js';
import * as RemoteSearch from '../remoteSearch.js';
import {Grid} from './grid.js';
import {AppItem, DisplayType, Item, SearchResultItem} from './items.js';
import {logErrorUnlessCancelled} from '../../misc/errorUtils.js';
import * as ParentalControlsManager from '../../misc/parentalControlsManager.js';

const SEARCH_PROVIDERS_SCHEMA = 'org.gnome.desktop.search-providers';
const SEARCH_TIMEOUT = 150;
const SEARCH_ICON_SIZE = 48;
const MAX_LIST_RESULTS = 5;

/**
 * The results of a single search provider
 */
const ProviderResults = GObject.registerClass({
    GTypeFlags: GObject.TypeFlags.ABSTRACT,
}, class StartMenuProviderResults extends St.BoxLayout {
    _init(view, provider, resultsView) {
        super._init({
            orientation: Clutter.Orientation.VERTICAL,
            x_expand: true,
            visible: false,
        });

        this._view = view;
        this._provider = provider;
        this._resultsView = resultsView;
        this._items = new Map();
        this._cancellable = new Gio.Cancellable();

        this.connect('destroy', () => this._onDestroy());
    }

    _onDestroy() {
        this._cancellable.cancel();
        // Not all items are necessarily parented
        this._items.forEach(item => item.destroy());
        this._items.clear();
    }

    clear() {
        this._cancellable.cancel();
        this.hide();
        this._items.forEach(item => item.destroy());
        this._items.clear();
    }

    getFirstResult() {
        return this.visible ? this._container.get_first_child() : null;
    }

    async _ensureItems(ids) {
        const neededIds = ids.filter(id => !this._items.has(id));
        if (neededIds.length === 0)
            return true;

        const cancellable = this._cancellable;
        const metas = await this._provider.getResultMetas(neededIds, cancellable);
        if (cancellable.is_cancelled())
            return false;

        if (metas.length !== neededIds.length || metas.some(m => !m.id || !m.name))
            throw new Error(`Invalid result metas returned by search provider ${this._provider.id}`);

        neededIds.forEach((id, i) => this._items.set(id, this._createItem(metas[i])));
        return true;
    }

    async update(ids) {
        this._cancellable.cancel();
        this._cancellable = new Gio.Cancellable();

        const results = this._provider.filterResults(ids, this._maxResults);

        if (!await this._ensureItems(results))
            return;

        this.hide();
        this._container.remove_all_children();
        results.forEach(id => this._container.add_child(this._items.get(id)));
        this._setMoreCount(ids.length - results.length);
        this.visible = results.length > 0;
    }

    _setMoreCount(_count) {
    }
});

const GridResults = GObject.registerClass(
class StartMenuGridResults extends ProviderResults {
    _init(view, provider, resultsView, columns) {
        super._init(view, provider, resultsView);

        this._maxResults = columns;
        this._container = new Grid(columns);
        this.add_child(this._container);
    }

    _createItem(meta) {
        const app = Shell.AppSystem.get_default().lookup_app(meta.id);
        if (app)
            return new AppItem(this._view, app, DisplayType.GRID);

        return new SearchResultItem(this._view,
            this._provider, meta, this._resultsView, DisplayType.GRID);
    }
});

const ProviderHeader = GObject.registerClass(
class StartMenuProviderHeader extends Item {
    _init(view, provider, resultsView) {
        super._init(view, DisplayType.LIST, {
            x_align: Clutter.ActorAlign.START,
        });
        this.add_style_class_name('provider-header');

        this._provider = provider;
        this._resultsView = resultsView;

        this.description = provider.appInfo.get_description()?.split('\n')[0];
        this._addLabel(provider.appInfo.get_name());

        this._moreLabel = new St.Label({
            y_align: Clutter.ActorAlign.CENTER,
            visible: false,
        });
        this._box.add_child(this._moreLabel);
    }

    setMoreCount(count) {
        this._moreLabel.text = ngettext('%d more', '%d more', count).format(count);
        this._moreLabel.visible = count > 0 && this._provider.canLaunchSearch;
    }

    activate() {
        Main.overview.hide();
        this._provider.launchSearch(this._resultsView.terms);
    }
});

const ListResults = GObject.registerClass(
class StartMenuListResults extends ProviderResults {
    _init(view, provider, resultsView) {
        super._init(view, provider, resultsView);
        this.add_style_class_name('start-menu-list-results');

        this._maxResults = MAX_LIST_RESULTS;

        this._header = new ProviderHeader(view, provider, resultsView);
        this.add_child(this._header);

        this._container = new St.BoxLayout({
            style_class: 'start-menu-list',
            orientation: Clutter.Orientation.VERTICAL,
            x_expand: true,
        });
        this.add_child(this._container);
    }

    _createItem(meta) {
        return new SearchResultItem(this._view,
            this._provider, meta, this._resultsView, DisplayType.LIST);
    }

    _setMoreCount(count) {
        this._header.setMoreCount(count);
    }
});

export const SearchResults = GObject.registerClass(
class StartMenuSearchResults extends St.BoxLayout {
    _init(view, columns) {
        super._init({
            orientation: Clutter.Orientation.VERTICAL,
            x_expand: true,
            y_expand: true,
        });

        this._view = view;
        this._columns = columns;

        this._terms = [];
        this._results = new Map();
        // Set up on the first search
        this._providers = null;
        this._defaultResult = null;
        this._searchTimeoutId = 0;
        this._cancellable = new Gio.Cancellable();

        this._content = new St.BoxLayout({
            orientation: Clutter.Orientation.VERTICAL,
            x_expand: true,
        });
        this.add_child(this._content);

        this._statusBox = new St.BoxLayout({
            style_class: 'start-menu-search-status',
            orientation: Clutter.Orientation.VERTICAL,
            x_expand: true,
            x_align: Clutter.ActorAlign.CENTER,
        });
        this.add_child(this._statusBox);

        this._spinner = new Spinner(SEARCH_ICON_SIZE, {hideOnStop: true});
        this._statusBox.add_child(this._spinner);
        this._statusIcon = new St.Icon({
            icon_name: 'edit-find-symbolic',
            icon_size: SEARCH_ICON_SIZE,
        });
        this._statusBox.add_child(this._statusIcon);
        this._statusLabel = new St.Label({
            style_class: 'start-menu-search-status-title',
            x_align: Clutter.ActorAlign.CENTER,
        });
        this._statusBox.add_child(this._statusLabel);
        this._hintLabel = new St.Label({
            text: _('Try a different search'),
            x_align: Clutter.ActorAlign.CENTER,
        });
        this._statusBox.add_child(this._hintLabel);

        this._settings = new Gio.Settings({schema_id: SEARCH_PROVIDERS_SCHEMA});
        this._settings.connectObject('changed',
            () => this._unloadProviders(), this);
        Shell.AppSystem.get_default().connectObject('installed-changed',
            () => this._unloadProviders(), this);
        ParentalControlsManager.getDefault().connectObject('app-filter-changed',
            () => this._unloadProviders(), this);

        this.connect('destroy', () => this._onDestroy());
    }

    _onDestroy() {
        this._clearSearchTimeout();
        this._cancellable.cancel();
        this._providers = null;
    }

    get terms() {
        return this._terms;
    }

    get defaultResult() {
        return this._defaultResult;
    }

    _loadProviders() {
        if (this._providers)
            return;

        const parentalControlsManager = ParentalControlsManager.getDefault();
        const appProvider = new AppSearchProvider();

        this._providers = [
            appProvider,
            ...RemoteSearch.loadRemoteSearchProviders(this._settings)
                .filter(p => parentalControlsManager.shouldShowApp(p.appInfo)),
        ];

        this._displays = new Map();
        for (const provider of this._providers) {
            const display = provider === appProvider
                ? new GridResults(this._view, provider, this, this._columns)
                : new ListResults(this._view, provider, this);
            this._displays.set(provider, display);
            this._content.add_child(display);
        }
    }

    _unloadProviders() {
        if (!this._providers)
            return;

        const terms = this._terms;
        this.setTerms([]);

        this._content.destroy_all_children();
        this._providers = null;
        this._displays = null;

        // Restart an active search
        this.setTerms(terms);
    }

    _clearSearchTimeout() {
        if (this._searchTimeoutId)
            GLib.source_remove(this._searchTimeoutId);
        this._searchTimeoutId = 0;
    }

    setTerms(terms) {
        const searchString = terms.join(' ');
        const previousSearchString = this._terms.join(' ');
        if (searchString === previousSearchString)
            return;

        this._cancellable.cancel();
        this._cancellable = new Gio.Cancellable();

        this._isSubSearch = this._terms.length > 0 &&
            searchString.startsWith(previousSearchString);
        this._terms = terms;
        this._activateWhenReady = false;

        if (terms.length === 0) {
            this._clearSearchTimeout();
            this._setDefaultResult(null);
            this._results.clear();
            this._displays?.forEach(display => display.clear());
            this._spinner.stop();
            return;
        }

        this._loadProviders();
        this._pending = new Set(this._providers);
        this._sync();

        if (!this._searchTimeoutId) {
            this._searchTimeoutId = GLib.timeout_add(
                GLib.PRIORITY_DEFAULT, SEARCH_TIMEOUT, () => {
                    this._searchTimeoutId = 0;
                    this._search();
                    return GLib.SOURCE_REMOVE;
                });
        }
    }

    _search() {
        this._clearSearchTimeout();

        for (const provider of this._providers)
            this._searchProvider(provider).catch(logErrorUnlessCancelled);
    }

    async _searchProvider(provider) {
        const cancellable = this._cancellable;
        const previousResults = this._results.get(provider);
        let results = [];

        try {
            results = this._isSubSearch && previousResults
                ? await provider.getSubsearchResultSet(previousResults, this._terms, cancellable)
                : await provider.getInitialResultSet(this._terms, cancellable);
        } catch (e) {
            logErrorUnlessCancelled(e);
        }

        if (cancellable.is_cancelled())
            return;

        this._results.set(provider, results);

        try {
            await this._displays.get(provider).update(results);
        } finally {
            if (!cancellable.is_cancelled()) {
                this._pending.delete(provider);
                this._sync();
            }
        }
    }

    _sync() {
        let result = null;
        // Whether results that arrive later may still end up in front
        let isFinal = true;
        for (const [provider, display] of this._displays) {
            isFinal &&= !this._pending.has(provider);
            result = display.getFirstResult();
            if (result)
                break;
        }
        this._setDefaultResult(result);

        if (this._activateWhenReady && isFinal) {
            this._activateWhenReady = false;
            if (result) {
                result.emit('clicked', 1);
                return;
            }
        }

        const searching = this._pending.size > 0;
        this._content.visible = result !== null;
        this._statusBox.visible = result === null;
        this._statusIcon.visible = !searching;
        this._hintLabel.visible = !searching;
        this._statusLabel.text = searching ? _('Searching') : _('No Results Found');

        if (searching && !result)
            this._spinner.play();
        else
            this._spinner.stop();
    }

    _setDefaultResult(result) {
        if (this._defaultResult === result)
            return;

        this._defaultResult?.disconnectObject(this);
        this._defaultResult?.remove_style_pseudo_class('selected');
        this._defaultResult = result;
        this._defaultResult?.connectObject('destroy',
            () => (this._defaultResult = null), this);
        this.highlightDefault(true);
    }

    /**
     * @param {bool} highlight - whether to mark the result activated by Enter
     */
    highlightDefault(highlight) {
        if (highlight)
            this._defaultResult?.add_style_pseudo_class('selected');
        else
            this._defaultResult?.remove_style_pseudo_class('selected');
    }

    /**
     * Activate the first result, once there is one
     */
    activateDefault() {
        // If we have a search queued up, force the search now
        if (this._searchTimeoutId)
            this._search();

        this._activateWhenReady = true;
        this._sync();
    }
});
