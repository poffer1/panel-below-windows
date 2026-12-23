import Clutter from 'gi://Clutter';
import Meta from 'gi://Meta';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import { Workspace } from 'resource:///org/gnome/shell/ui/workspace.js';

import {
    getWindowGroup,
    reparentActor,
} from './desktop-helper.js';

/**
 * Overview Mode handler for `'ui-group-below-windows'` ("Panel stationary below windows").
 *
 * Architecture:
 * - During Overview open/close transitions (`stateAdjustment.value < 0.99`, `0 <-> 1`),
 *   inserts a sibling container (`_bgLayer`) into `Main.layoutManager.overviewGroup`
 *   directly below `overviewRoot` (`ControlsManager`):
 *     1. Bottom of `_bgLayer`: clones of Overview chrome (`searchBin`, `dash`, `thumbnailsBox`)
 *        so the shrinking/expanding wallpaper naturally covers and reveals them.
 *     2. Middle of `_bgLayer`: clones of each `Workspace._background` (`_bgClones`),
 *        while guarding the real `WorkspaceBackground` at `opacity = 0` so it never
 *        paints over the stationary panel.
 *     3. Top of `_bgLayer`: stationary panel clones (`ensureDesktopClone` or fallback
 *        clones), sitting above the wallpaper and below the live zooming windows in `overviewRoot`.
 * - Once Overview settles into State 1 (Workspace Overview) or State 2 (App Grid)
 *   (`stateAdjustment.value >= 0.99`), `_bgLayer` is torn down and the real interactive
 *   panel is restored in `uiGroup` with button-only input regions.
 */
export class OverviewPanelBelowWindowsHandler {
    constructor(ext) {
        this._ext = ext;
        this._pendingFocusWindow = null;
        this._pendingWindowActors = new Set();
        this._workspaces = new Set();
        this._bgClones = new Map();
        this._chromeClones = new Map();
        this._fallbackPanelClones = new Map();
        this._bgLayer = null;
        this._paddedSearchBin = null;
    }

    /**
     * Hooks `Workspace._init` to track workspace backgrounds, listens to Overview
     * `_stateAdjustment` transitions (`0 <-> 1`), and connects `showing`/`hidden` signals.
     */
    init(injectionManager) {
        const handler = this;

        injectionManager.overrideMethod(
            Workspace.prototype,
            '_init',
            original => function (...args) {
                const res = original.apply(this, args);
                handler._workspaces.add(this);
                const syncWs = () => {
                    if (handler._bgLayer)
                        handler._syncTransition(true);
                };
                const bgGeomTarget = {};
                this._pbwBgGeomTarget = bgGeomTarget;
                this.connectObject(
                    'notify::allocation', syncWs,
                    'notify::scale-x', syncWs,
                    'notify::scale-y', syncWs,
                    'notify::translation-x', syncWs,
                    'notify::translation-y', syncWs,
                    'destroy', () => {
                        try { this._background?.disconnectObject(bgGeomTarget); } catch {}
                        handler._destroyBgClone(this);
                        handler._workspaces.delete(this);
                    },
                    handler
                );
                this._background?.connectObject(
                    'notify::allocation', syncWs,
                    'notify::scale-x', syncWs,
                    'notify::scale-y', syncWs,
                    'notify::translation-x', syncWs,
                    'notify::translation-y', syncWs,
                    bgGeomTarget
                );
                return res;
            }
        );

        const controls = Main.overview._overview?._controls;
        controls?._stateAdjustment?.connectObject(
            'notify::value', () => this._syncTransition(),
            this
        );

        Main.overview.connectObject(
            'showing', () => {
                this.setPendingFocusWindow(null);
                this._ext._applyMode('overview');
            },
            'hiding', () => {
                if (this._ext._overviewMode === 'ui-group-below-windows')
                    this._syncTransition();
            },
            'hidden', () => {
                this.updateOverviewPadding(false);
                const pending = this._pendingFocusWindow;
                this.setPendingFocusWindow(null);
                if (pending)
                    this._activateIfUnfocused(pending);

                if (!this._ext._isSwitchingWorkspace && !this._ext._isCloneDrivenMode?.())
                    this._ext._restorePanelOpacity();
                this._ext._syncManagedPanels();
                this._teardownLayer();
                this._ext._applyMode('desktop');
            },
            this
        );
    }

    /**
     * Returns true when Overview is visible in `workspace-clone` mode.
     */
    isWorkspaceCloneActive() {
        return false;
    }

    /**
     * Returns true while `'ui-group-below-windows'` is selected, Overview is visible
     * or animating (`showing`/`hiding`), and `_stateAdjustment.value < 0.99`.
     */
    isUiGroupBelowWindowsActive() {
        if (this._ext._overviewMode !== 'ui-group-below-windows')
            return false;
        if (!Main.overview.visible && !Main.layoutManager.overviewGroup?.visible)
            return false;
        const stateVal = Main.overview._overview?._controls?._stateAdjustment?.value ?? 1;
        return stateVal < 0.99;
    }

    /**
     * Re-applies layout and opacity rules after `overview-mode` changes in GSettings.
     */
    onOverviewModeChanged() {
        if (this._ext._overviewMode !== 'ui-group-below-windows')
            this._teardownLayer();

        if (!this._ext._isSwitchingWorkspace) {
            if (!this._ext._isCloneDrivenMode?.())
                this._ext._restorePanelOpacity();
            this._ext._applyMode(this._ext._getActiveMode());
        }
    }

    /**
     * Updates Overview top padding when `overview-ui-group-padding` is toggled.
     */
    onOverviewPaddingChanged() {
        const active = this._ext._overviewMode === 'ui-group-below-windows' &&
            (Main.overview.visible || Boolean(Main.layoutManager.overviewGroup?.visible));
        this.updateOverviewPadding(active && this._ext._overviewUiGroupPadding);
    }

    /**
     * Rebuilds or resizes mode-specific actors when monitor configuration changes.
     */
    onMonitorsChanged() {
        this._teardownLayer();
        if (Main.overview.visible) {
            this._syncTransition();
            this.onOverviewPaddingChanged();
        }
    }

    /**
     * Updates padding or clone transforms when panel dimensions change.
     */
    onPanelAllocationChanged() {
        if (Main.overview.visible) {
            this._syncTransition();
            this.onOverviewPaddingChanged();
        }
    }

    /**
     * Prepares panels on Overview entry (`showing`): keeps persistent desktop clones
     * alive if present, restores panels to `uiGroup`, and initializes `_bgLayer` before frame 1.
     */
    apply() {
        this._ext._desktopHandler?.onLeave?.(false);
        this._ext._syncManagedPanels();
        this._ext._restorePanelsToUiGroup(false);
        // Pass forceActive=true because 'showing' fires before overview.visible flips true;
        // without it, ws._background stays opaque above the panel on frame 1.
        this._syncTransition(true);
        this.onOverviewPaddingChanged();
    }

    /**
     * Applies or clears top margin on Overview’s search entry bin to avoid panel overlap.
     */
    updateOverviewPadding(enable) {
        if (this._paddedSearchBin) {
            try { this._paddedSearchBin.set_style(null); } catch {}
            this._paddedSearchBin = null;
        }
        if (!enable)
            return;

        const searchBin = Main.overview._overview?._controls?._searchEntryBin;
        const panelH = Math.round(Main.layoutManager.panelBox?.height ?? 0);
        if (searchBin && panelH > 0) {
            searchBin.set_style(`margin-top: ${panelH}px;`);
            this._paddedSearchBin = searchBin;
        }
    }
    /**
     * Synchronizes the `_bgLayer` stack (`chromeClones` -> `bgClones` -> `panelClones`)
     * during `0 <-> 1` transitions, or restores the native `uiGroup` panel at `>= 0.99`.
     */
    _syncTransition(forceActive = false) {
        if (this._ext._overviewMode !== 'ui-group-below-windows')
            return;

        const stateVal = Main.overview._overview?._controls?._stateAdjustment?.value ?? 1;
        const active = forceActive ? stateVal < 0.99 : this.isUiGroupBelowWindowsActive();
        if (!active) {
            if (this._bgLayer) {
                if (!this._ext._isSwitchingWorkspace && !this._ext._isCloneDrivenMode?.())
                    this._ext._restorePanelOpacity();
                this._ext._syncManagedPanels();
                this._teardownLayer();
                this._ext._scheduleInputRegionSync();
            }
            return;
        }

        const overviewGroup = Main.layoutManager.overviewGroup;
        const overviewRoot = Main.overview._overview;
        if (!overviewGroup || !overviewRoot)
            return;

        if (!this._bgLayer) {
            this._bgLayer = new Clutter.Actor({
                reactive: false,
                layout_manager: new Clutter.FixedLayout(),
                width: global.stage.width,
                height: global.stage.height,
            });
            overviewGroup.insert_child_below(this._bgLayer, overviewRoot);
        }

        // 1. Bottom: Search bar, dash, and workspace strip clones
        const controls = Main.overview._overview?._controls;
        const searchBin = controls?._searchEntryBin ?? controls?._searchEntry?.get_parent();
        const dash = controls?.dash ?? Main.overview.dash;
        const thumbnailsBox = controls?._thumbnailsBox;

        for (const widget of [searchBin, dash, thumbnailsBox]) {
            if (!widget)
                continue;
            widget.remove_transition('opacity');
            // Keep opacity=1 (1/255 alpha) across 0 <-> 1: visible=false stops layout allocation,
            // while opacity=0 in Mutter 48 skips repainting updated textures on resize.
            widget.opacity = 1;
            let cClone = this._chromeClones.get(widget);
            if (!cClone) {
                cClone = new Clutter.Clone({ source: widget, reactive: false, visible: false });
                this._chromeClones.set(widget, cClone);
                this._bgLayer.add_child(cClone);
            }
            if (!widget.visible || !widget.has_allocation()) {
                cClone.visible = false;
                continue;
            }
            const [wx, wy] = widget.get_transformed_position();
            const [ww, wh] = widget.get_transformed_size();
            if (!Number.isFinite(wx) || !Number.isFinite(wy) ||
                !Number.isFinite(ww) || !Number.isFinite(wh) || ww <= 0 || wh <= 0) {
                cClone.visible = false;
                continue;
            }
            cClone.set_position(wx, wy);
            cClone.set_size(ww, wh);
            cClone.visible = true;
            this._bgLayer.set_child_below_sibling(cClone, null);
        }

        // 2. Top of _bgLayer: Stationary panel clone (below overviewRoot windows)
        this._ext._desktopHandler?.disableAllPanelSubtrees?.();
        this._ext._setPanelOpacity(0);
        const desktopHandler = this._ext._desktopHandler;
        let firstPanelClone = null;
        for (const [actor] of this._ext._managedPanels) {
            let pClone = desktopHandler?.ensureDesktopClone?.(actor);
            if (!pClone) {
                pClone = this._fallbackPanelClones.get(actor);
                if (!pClone) {
                    pClone = new Clutter.Clone({ source: actor, reactive: false, visible: false });
                    this._fallbackPanelClones.set(actor, pClone);
                }
            }
            // Guard reparenting so pClone is not detached/re-attached on every frame.
            if (pClone.get_parent() !== this._bgLayer)
                reparentActor(pClone, this._bgLayer);
            if (Number.isFinite(actor.x) && Number.isFinite(actor.y))
                pClone.set_position(Math.round(actor.x), Math.round(actor.y));
            if (actor.width > 0 && actor.height > 0)
                pClone.set_size(Math.round(actor.width), Math.round(actor.height));
            pClone.visible = actor.visible;
            this._bgLayer.set_child_above_sibling(pClone, null);
            if (!firstPanelClone)
                firstPanelClone = pClone;
        }

        // 3. Middle: Active workspace background clone (above chrome clones, below panel clone)
        for (const ws of this._workspaces) {
            const bg = ws._background;
            if (!bg || !bg.has_allocation())
                continue;
            const bgBox = bg.get_allocation_box();
            if (bgBox.get_width() <= 0 || bgBox.get_height() <= 0)
                continue;
            const [bx, by] = bg.get_transformed_position();
            const [bw, bh] = bg.get_transformed_size();
            if (!Number.isFinite(bx) || !Number.isFinite(by) ||
                !Number.isFinite(bw) || !Number.isFinite(bh) || bw <= 0 || bh <= 0)
                continue;
            bg.remove_transition('opacity');
            bg.opacity = 0;
            let clone = this._bgClones.get(ws);
            if (!clone) {
                clone = new Clutter.Clone({ source: bg, reactive: false, visible: false });
                this._bgClones.set(ws, clone);
                this._bgLayer.add_child(clone);
                // WorkspaceBackground resets its opacity=255 inside overviewRoot (above _bgLayer)
                // during 0 <-> 1; force it back to 0 so it never paints over panelClone.
                bg.connectObject('notify::opacity', () => {
                    if (this.isUiGroupBelowWindowsActive() && bg.opacity !== 0) {
                        bg.remove_transition('opacity');
                        bg.opacity = 0;
                    }
                }, this);
            }
            clone.set_position(bx, by);
            clone.set_size(bw, bh);
            clone.opacity = ws.visible && bg.visible ? 255 : 0;
            clone.visible = true;
            if (firstPanelClone?.get_parent() === this._bgLayer)
                this._bgLayer.set_child_below_sibling(clone, firstPanelClone);
            else
                this._bgLayer.set_child_above_sibling(clone, null);
        }
    }

    /**
     * Disconnects signals and destroys the background clone associated with `ws`.
     */
    _destroyBgClone(ws) {
        const clone = this._bgClones.get(ws);
        if (clone) {
            try { clone.visible = false; clone.destroy(); } catch {}
            this._bgClones.delete(ws);
        }
        try {
            if (ws?._background) {
                ws._background.disconnectObject(this);
                ws._background.opacity = 255;
            }
        } catch {}
    }

    /**
     * Restores original chrome/background opacities, returns persistent desktop clones
     * to `windowGroup`, destroys temporary clones, and removes `_bgLayer`.
     */
    _teardownLayer() {
        for (const [widget, cClone] of this._chromeClones) {
            try { widget.opacity = 255; } catch {}
            try { cClone.visible = false; cClone.destroy(); } catch {}
        }
        this._chromeClones.clear();

        for (const ws of [...this._workspaces])
            this._destroyBgClone(ws);

        for (const [, fClone] of this._fallbackPanelClones) {
            try { fClone.destroy(); } catch {}
        }
        this._fallbackPanelClones.clear();

        const windowGroup = getWindowGroup();
        const desktopClones = this._ext._desktopHandler?._desktopClones;
        if (desktopClones && windowGroup) {
            for (const [, clone] of desktopClones) {
                if (clone?.get_parent() === this._bgLayer)
                    reparentActor(clone, windowGroup);
            }
        }
        if (this._bgLayer) {
            try { this._bgLayer.destroy(); } catch {}
            this._bgLayer = null;
        }
    }

    /**
     * Handles newly created windows (stacking desktop windows or deferring focus until Overview closes).
     */
    onWindowCreated(metaWindow) {
        if (metaWindow.get_window_type() !== Meta.WindowType.NORMAL)
            return;

        if (Main.overview.visible)
            this.setPendingFocusWindow(metaWindow);

        const actor = metaWindow.get_compositor_private();
        if (actor) {
            this._pendingWindowActors.add(actor);
            actor.connectObject(
                'first-frame', () => {
                    this._pendingWindowActors.delete(actor);
                    try { actor.disconnectObject(this); } catch {}
                    if (Main.overview.visible)
                        this.setPendingFocusWindow(metaWindow);
                    else
                        this._activateIfUnfocused(metaWindow);
                },
                'destroy', () => {
                    this._pendingWindowActors.delete(actor);
                },
                this
            );
        }
    }

    /**
     * Tracks a window opened during Overview to activate once Overview finishes closing.
     */
    setPendingFocusWindow(metaWindow) {
        if (this._pendingFocusWindow) {
            try { this._pendingFocusWindow.disconnectObject(this); } catch {}
        }
        this._pendingFocusWindow = metaWindow;
        metaWindow?.connectObject('unmanaging', () => this.setPendingFocusWindow(null), this);
    }

    /**
     * Activates `metaWindow` if no normal window currently holds focus.
     */
    _activateIfUnfocused(metaWindow) {
        if (!metaWindow || metaWindow.has_focus())
            return;
        const focused = global.display.focus_window;
        if (!focused || this._ext._isDesktopWindow(focused) || metaWindow.demands_attention)
            Main.activateWindow(metaWindow);
    }

    /**
     * Clears Overview padding, pending focus tracking, `_bgLayer`, and all signal listeners.
     */
    destroy() {
        for (const actor of this._pendingWindowActors) {
            try { actor.disconnectObject(this); } catch {}
        }
        this._pendingWindowActors.clear();
        this.updateOverviewPadding(false);
        this.setPendingFocusWindow(null);
        this._teardownLayer();

        for (const ws of [...this._workspaces]) {
            if (ws._pbwBgGeomTarget) {
                try { ws._background?.disconnectObject(ws._pbwBgGeomTarget); } catch {}
                delete ws._pbwBgGeomTarget;
            }
            try { ws._background?.disconnectObject(this); } catch {}
            try { ws.disconnectObject(this); } catch {}
        }
        this._workspaces.clear();

        for (const obj of [
            Main.overview,
            Main.overview._overview?._controls?._stateAdjustment,
        ]) {
            try { obj?.disconnectObject(this); } catch {}
        }
    }
}
