import Clutter from 'gi://Clutter';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import { Workspace } from 'resource:///org/gnome/shell/ui/workspace.js';
import { getWindowGroup, OverviewBaseHandler, reparentActor, safe } from './desktop-helper.js';

const GEOM_SIGNALS = ['notify::allocation', 'notify::scale-x', 'notify::scale-y', 'notify::translation-x', 'notify::translation-y'];

/** Returns `[x, y, width, height]` if `actor` is allocated with positive finite bounds, else `null`. */
function getValidBounds(actor) {
    if (!actor?.has_allocation()) return null;
    const [x, y] = actor.get_transformed_position();
    const [w, h] = actor.get_transformed_size();
    return [x, y, w, h].every(Number.isFinite) && w > 0 && h > 0 ? [x, y, w, h] : null;
}

/** Overview Mode (`ui-group-below-windows`): keeps panel clones stationary between wallpaper and zooming windows. */
export class OverviewPanelBelowWindowsHandler extends OverviewBaseHandler {
    constructor(ext) {
        super(ext);
        Object.assign(this, {
            _workspaces: new Set(),
            _bgClones: new Map(),
            _chromeClones: new Map(),
            _fallbackPanelClones: new Map(),
            _bgLayer: null,
            _paddedSearchBin: null,
        });
    }

    /** Hooks `Workspace._init` and Overview `_stateAdjustment`/`showing`/`hiding`/`hidden` signals. */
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

    /** Returns `false` (this handler keeps the panel stationary rather than cloning inside workspaces). */
    isWorkspaceCloneActive() { return false; }

    /** Returns true while `'ui-group-below-windows'` is active and Overview is transitioning (`0 <-> 1`). */
    isUiGroupBelowWindowsActive() {
        const { overview } = Main;
        return this._ext._overviewMode === 'ui-group-below-windows' &&
            (overview.visible || Boolean(Main.layoutManager.overviewGroup?.visible)) &&
            (overview._overview?._controls?._stateAdjustment?.value ?? 1) < 0.99;
    }

    /** Tears down `_bgLayer` if switching away from `'ui-group-below-windows'` and re-applies mode. */
    onOverviewModeChanged() {
        if (this._ext._overviewMode !== 'ui-group-below-windows') this._teardownLayer();
        if (!this._ext._isSwitchingWorkspace) {
            if (!this._ext._isCloneDrivenMode?.()) this._ext._restorePanelOpacity();
            this._ext._applyMode(this._ext._getActiveMode());
        }
    }

    /** Updates top margin on Overview's search bar when `overview-ui-group-padding` changes. */
    onOverviewPaddingChanged() {
        const active = this._ext._overviewMode === 'ui-group-below-windows' &&
            (Main.overview.visible || Boolean(Main.layoutManager.overviewGroup?.visible));
        this.updateOverviewPadding(active && this._ext._overviewUiGroupPadding);
    }

    /** Rebuilds `_bgLayer` and search padding when monitor layout changes. */
    onMonitorsChanged() {
        this._teardownLayer();
        if (Main.overview.visible) { this._syncTransition(); this.onOverviewPaddingChanged(); }
    }

    /** Re-syncs `_bgLayer` geometry and search padding when panel dimensions change. */
    onPanelAllocationChanged() {
        if (Main.overview.visible) { this._syncTransition(); this.onOverviewPaddingChanged(); }
    }

    /** Restores panels to `uiGroup` on Overview entry and initializes `_bgLayer` before frame 1. */
    apply() {
        this._ext._desktopHandler?.onLeave?.(false);
        this._ext._syncManagedPanels();
        this._ext._restorePanelsToUiGroup(false);
        this._syncTransition(true);
        this.onOverviewPaddingChanged();
    }

    /** Applies or clears `margin-top` on `_searchEntryBin` to prevent panel overlap. */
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
    /** Stacks chrome clones, wallpaper clones, and panel clones inside `_bgLayer` during `0 <-> 1`. */
    _syncTransition(forceActive = false) {
        if (this._ext._overviewMode !== 'ui-group-below-windows') return;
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
        if (!overviewGroup || !overviewRoot) return;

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

    /** Destroys the wallpaper clone for `ws` and restores `ws._background.opacity = 255`. */
    _destroyBgClone(ws) {
        safe(() => this._bgClones.get(ws)?.destroy());
        this._bgClones.delete(ws);
        safe(() => { ws?._background?.disconnectObject(this); if (ws?._background) ws._background.opacity = 255; });
    }

    /** Restores chrome opacities, returns persistent panel clones to `windowGroup`, and destroys `_bgLayer`. */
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

    /** Clears focus tracking, search padding, `_bgLayer`, and all Overview/Workspace signal listeners. */
    destroy() {
        this._destroyFocusTracking();
        this.updateOverviewPadding(false);
        this._teardownLayer();
        for (const ws of [...this._workspaces]) {
            safe(() => ws._background?.disconnectObject(ws._pbwBgGeomTarget));
            delete ws._pbwBgGeomTarget;
            safe(() => ws._background?.disconnectObject(this));
            safe(() => ws.disconnectObject(this));
        }
        this._workspaces.clear();
        for (const obj of [Main.overview, Main.overview._overview?._controls?._stateAdjustment])
            safe(() => obj?.disconnectObject(this));
    }
}
