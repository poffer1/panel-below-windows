import Clutter from 'gi://Clutter';
import Meta from 'gi://Meta';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import { Workspace } from 'resource:///org/gnome/shell/ui/workspace.js';
import { getWindowGroup, reparentActor } from './desktop-helper.js';

const GEOM_SIGNALS = ['notify::allocation', 'notify::scale-x', 'notify::scale-y', 'notify::translation-x', 'notify::translation-y'];
const safe = fn => { try { fn(); } catch {} };

function getValidBounds(actor) {
    if (!actor?.has_allocation())
        return null;
    const [x, y] = actor.get_transformed_position();
    const [w, h] = actor.get_transformed_size();
    return [x, y, w, h].every(Number.isFinite) && w > 0 && h > 0 ? [x, y, w, h] : null;
}

export class OverviewPanelBelowWindowsHandler {
    constructor(ext) {
        Object.assign(this, {
            _ext: ext,
            _pendingFocusWindow: null,
            _pendingWindowActors: new Set(),
            _workspaces: new Set(),
            _bgClones: new Map(),
            _chromeClones: new Map(),
            _fallbackPanelClones: new Map(),
            _bgLayer: null,
            _paddedSearchBin: null,
        });
    }

    init(injectionManager) {
        const handler = this;
        injectionManager.overrideMethod(Workspace.prototype, '_init', original => function (...args) {
            const res = original.apply(this, args);
            handler._workspaces.add(this);
            const syncWs = () => handler._bgLayer && handler._syncTransition(true);
            this._pbwBgGeomTarget = {};

            for (const sig of GEOM_SIGNALS) {
                this.connectObject(sig, syncWs, handler);
                this._background?.connectObject(sig, syncWs, this._pbwBgGeomTarget);
            }
            this.connectObject('destroy', () => {
                safe(() => this._background?.disconnectObject(this._pbwBgGeomTarget));
                handler._destroyBgClone(this);
                handler._workspaces.delete(this);
            }, handler);
            return res;
        });

        Main.overview._overview?._controls?._stateAdjustment?.connectObject('notify::value', () => this._syncTransition(), this);
        Main.overview.connectObject(
            'showing', () => { this.setPendingFocusWindow(null); this._ext._applyMode('overview'); },
            'hiding', () => { if (this._ext._overviewMode === 'ui-group-below-windows') this._syncTransition(); },
            'hidden', () => {
                this.updateOverviewPadding(false);
                const pending = this._pendingFocusWindow;
                this.setPendingFocusWindow(null);
                if (pending) this._activateIfUnfocused(pending);
                if (!this._ext._isSwitchingWorkspace && !this._ext._isCloneDrivenMode?.())
                    this._ext._restorePanelOpacity();
                this._ext._syncManagedPanels();
                this._teardownLayer();
                this._ext._applyMode('desktop');
            },
            this
        );
    }

    isWorkspaceCloneActive() { return false; }

    isUiGroupBelowWindowsActive() {
        const { overview } = Main;
        return this._ext._overviewMode === 'ui-group-below-windows' &&
            (overview.visible || Boolean(Main.layoutManager.overviewGroup?.visible)) &&
            (overview._overview?._controls?._stateAdjustment?.value ?? 1) < 0.99;
    }

    onOverviewModeChanged() {
        if (this._ext._overviewMode !== 'ui-group-below-windows')
            this._teardownLayer();
        if (!this._ext._isSwitchingWorkspace) {
            if (!this._ext._isCloneDrivenMode?.())
                this._ext._restorePanelOpacity();
            this._ext._applyMode(this._ext._getActiveMode());
        }
    }

    onOverviewPaddingChanged() {
        const active = this._ext._overviewMode === 'ui-group-below-windows' &&
            (Main.overview.visible || Boolean(Main.layoutManager.overviewGroup?.visible));
        this.updateOverviewPadding(active && this._ext._overviewUiGroupPadding);
    }

    onMonitorsChanged() {
        this._teardownLayer();
        if (Main.overview.visible) { this._syncTransition(); this.onOverviewPaddingChanged(); }
    }

    onPanelAllocationChanged() {
        if (Main.overview.visible) { this._syncTransition(); this.onOverviewPaddingChanged(); }
    }

    apply() {
        this._ext._desktopHandler?.onLeave?.(false);
        this._ext._syncManagedPanels();
        this._ext._restorePanelsToUiGroup(false);
        this._syncTransition(true);
        this.onOverviewPaddingChanged();
    }

    updateOverviewPadding(enable) {
        safe(() => this._paddedSearchBin?.set_style(null));
        this._paddedSearchBin = null;
        const searchBin = enable ? Main.overview._overview?._controls?._searchEntryBin : null;
        const panelH = Math.round(Main.layoutManager.panelBox?.height ?? 0);
        if (searchBin && panelH > 0) {
            searchBin.set_style(`margin-top: ${panelH}px;`);
            this._paddedSearchBin = searchBin;
        }
    }

    _syncTransition(forceActive = false) {
        if (this._ext._overviewMode !== 'ui-group-below-windows')
            return;
        const stateVal = Main.overview._overview?._controls?._stateAdjustment?.value ?? 1;
        if (!(forceActive ? stateVal < 0.99 : this.isUiGroupBelowWindowsActive())) {
            if (this._bgLayer) {
                if (!this._ext._isSwitchingWorkspace && !this._ext._isCloneDrivenMode?.())
                    this._ext._restorePanelOpacity();
                this._ext._syncManagedPanels();
                this._teardownLayer();
                this._ext._scheduleInputRegionSync();
            }
            return;
        }

        const { overviewGroup } = Main.layoutManager;
        const overviewRoot = Main.overview._overview;
        if (!overviewGroup || !overviewRoot)
            return;

        if (!this._bgLayer) {
            this._bgLayer = new Clutter.Actor({ reactive: false, layout_manager: new Clutter.FixedLayout(), width: global.stage.width, height: global.stage.height });
            overviewGroup.insert_child_below(this._bgLayer, overviewRoot);
        }

        // 1. Chrome clones
        const controls = overviewRoot._controls;
        for (const widget of [controls?._searchEntryBin ?? controls?._searchEntry?.get_parent(), controls?.dash ?? Main.overview.dash, controls?._thumbnailsBox]) {
            if (!widget) continue;
            widget.remove_transition('opacity');
            widget.opacity = 1; // Keep 1/255 alpha so Mutter 48 repaints on resize
            let cClone = this._chromeClones.get(widget);
            if (!cClone) {
                cClone = new Clutter.Clone({ source: widget, reactive: false, visible: false });
                this._chromeClones.set(widget, cClone);
                this._bgLayer.add_child(cClone);
            }
            const b = widget.visible ? getValidBounds(widget) : null;
            cClone.visible = Boolean(b);
            if (b) { cClone.set_position(b[0], b[1]); cClone.set_size(b[2], b[3]); this._bgLayer.set_child_below_sibling(cClone, null); }
        }

        // 2. Stationary panel clones
        this._ext._desktopHandler?.disableAllPanelSubtrees?.();
        this._ext._setPanelOpacity(0);
        let firstPanelClone = null;
        for (const [actor] of this._ext._managedPanels) {
            let pClone = this._ext._desktopHandler?.ensureDesktopClone?.(actor) ?? this._fallbackPanelClones.get(actor);
            if (!pClone) {
                pClone = new Clutter.Clone({ source: actor, reactive: false, visible: false });
                this._fallbackPanelClones.set(actor, pClone);
            }
            if (pClone.get_parent() !== this._bgLayer) reparentActor(pClone, this._bgLayer);
            if (Number.isFinite(actor.x) && Number.isFinite(actor.y)) pClone.set_position(Math.round(actor.x), Math.round(actor.y));
            if (actor.width > 0 && actor.height > 0) pClone.set_size(Math.round(actor.width), Math.round(actor.height));
            pClone.visible = actor.visible;
            this._bgLayer.set_child_above_sibling(pClone, null);
            firstPanelClone ??= pClone;
        }

        // 3. Workspace background clones
        for (const ws of this._workspaces) {
            const bg = ws._background;
            const b = getValidBounds(bg);
            if (!b) continue;
            bg.remove_transition('opacity');
            bg.opacity = 0;
            let clone = this._bgClones.get(ws);
            if (!clone) {
                clone = new Clutter.Clone({ source: bg, reactive: false, visible: false });
                this._bgClones.set(ws, clone);
                this._bgLayer.add_child(clone);
                bg.connectObject('notify::opacity', () => {
                    if (this.isUiGroupBelowWindowsActive() && bg.opacity !== 0) { bg.remove_transition('opacity'); bg.opacity = 0; }
                }, this);
            }
            clone.set_position(b[0], b[1]);
            clone.set_size(b[2], b[3]);
            clone.opacity = ws.visible && bg.visible ? 255 : 0;
            clone.visible = true;
            firstPanelClone?.get_parent() === this._bgLayer
                ? this._bgLayer.set_child_below_sibling(clone, firstPanelClone)
                : this._bgLayer.set_child_above_sibling(clone, null);
        }
    }

    _destroyBgClone(ws) {
        safe(() => this._bgClones.get(ws)?.destroy());
        this._bgClones.delete(ws);
        safe(() => { ws?._background?.disconnectObject(this); if (ws?._background) ws._background.opacity = 255; });
    }

    _teardownLayer() {
        for (const [widget, clone] of this._chromeClones) { safe(() => { widget.opacity = 255; }); safe(() => clone.destroy()); }
        for (const [, clone] of this._fallbackPanelClones) safe(() => clone.destroy());
        this._chromeClones.clear();
        this._fallbackPanelClones.clear();
        for (const ws of [...this._workspaces]) this._destroyBgClone(ws);

        const windowGroup = getWindowGroup();
        for (const [, clone] of this._ext._desktopHandler?._desktopClones ?? []) {
            if (clone?.get_parent() === this._bgLayer && windowGroup) reparentActor(clone, windowGroup);
        }
        safe(() => this._bgLayer?.destroy());
        this._bgLayer = null;
    }

    onWindowCreated(metaWindow) {
        if (metaWindow.get_window_type() !== Meta.WindowType.NORMAL) return;
        if (Main.overview.visible) this.setPendingFocusWindow(metaWindow);
        const actor = metaWindow.get_compositor_private();
        if (!actor) return;
        this._pendingWindowActors.add(actor);
        actor.connectObject(
            'first-frame', () => {
                this._pendingWindowActors.delete(actor);
                safe(() => actor.disconnectObject(this));
                Main.overview.visible ? this.setPendingFocusWindow(metaWindow) : this._activateIfUnfocused(metaWindow);
            },
            'destroy', () => this._pendingWindowActors.delete(actor),
            this
        );
    }

    setPendingFocusWindow(metaWindow) {
        safe(() => this._pendingFocusWindow?.disconnectObject(this));
        this._pendingFocusWindow = metaWindow;
        metaWindow?.connectObject('unmanaging', () => this.setPendingFocusWindow(null), this);
    }

    _activateIfUnfocused(metaWindow) {
        if (!metaWindow || metaWindow.has_focus()) return;
        const focused = global.display.focus_window;
        if (!focused || this._ext._isDesktopWindow(focused) || metaWindow.demands_attention)
            Main.activateWindow(metaWindow);
    }

    destroy() {
        for (const actor of this._pendingWindowActors) safe(() => actor.disconnectObject(this));
        this._pendingWindowActors.clear();
        this.updateOverviewPadding(false);
        this.setPendingFocusWindow(null);
        this._teardownLayer();
        for (const ws of [...this._workspaces]) {
            safe(() => ws._background?.disconnectObject(this._pbwBgGeomTarget));
            delete ws._pbwBgGeomTarget;
            safe(() => ws._background?.disconnectObject(this));
            safe(() => ws.disconnectObject(this));
        }
        this._workspaces.clear();
        for (const obj of [Main.overview, Main.overview._overview?._controls?._stateAdjustment])
            safe(() => obj?.disconnectObject(this));
    }
}
