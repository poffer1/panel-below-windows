import Meta from 'gi://Meta';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';

/**
 * Overview Mode handler for `'ui-group'` ("Panel on top").
 *
 * Restores managed panels into `Main.layoutManager.uiGroup` above `overviewGroup`
 * while Overview is open (zero `Clutter.Clone` actors), with optional top-margin
 * padding on `_searchEntryBin` when `overview-ui-group-padding` is enabled.
 */
export class OverviewUiGroupHandler {
    constructor(ext) {
        this._ext = ext;
        this._pendingFocusWindow = null;
        this._pendingWindowActors = new Set();
        this._paddedOverviewWidgets = new Set();
    }

    /**
     * Registers GNOME Shell signal listeners and `InjectionManager` method overrides for this mode.
     */
    init() {
        Main.overview.connectObject(
            'showing', () => {
                this.setPendingFocusWindow(null);
                this._ext._applyMode('overview');
            },
            'hidden', () => {
                this.updateOverviewPadding(false);
                const pending = this._pendingFocusWindow;
                this.setPendingFocusWindow(null);
                if (pending)
                    this._activateIfUnfocused(pending);

                if (!this._ext._isSwitchingWorkspace)
                    this._ext._restorePanelOpacity();
                this._ext._syncManagedPanels();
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
     * Re-applies layout and opacity rules after `overview-mode` changes in GSettings.
     */
    onOverviewModeChanged() {
        if (!this._ext._isSwitchingWorkspace) {
            this._ext._restorePanelOpacity();
            this._ext._applyMode(this._ext._getActiveMode());
        }
    }

    /**
     * Updates Overview top padding when `overview-ui-group-padding` is toggled.
     */
    onOverviewPaddingChanged() {
        this.updateOverviewPadding(Main.overview.visible && this._ext._overviewUiGroupPadding);
    }

    /**
     * Rebuilds or resizes mode-specific actors when monitor configuration changes.
     */
    onMonitorsChanged() {
        if (Main.overview.visible)
            this.updateOverviewPadding(this._ext._overviewUiGroupPadding);
    }

    /**
     * Updates padding or clone transforms when panel dimensions change.
     */
    onPanelAllocationChanged() {
        if (Main.overview.visible)
            this.updateOverviewPadding(this._ext._overviewUiGroupPadding);
    }

    /**
     * Applies this mode’s scene-graph stacking, visibility, and layout rules.
     */
    apply() {
        this._ext._desktopHandler?.onLeave?.();
        this._ext._restorePanelOpacity();
        this._ext._restorePanelsToUiGroup(false);
        this.updateOverviewPadding(this._ext._overviewUiGroupPadding);
    }

    /**
     * Returns the maximum visible panel height on `monitorIndex` in pixels.
     */
    _getPanelHeightForMonitor(monitorIndex = Main.layoutManager.primaryIndex) {
        let maxHeight = 0;

        for (const [actor] of this._ext._managedPanels) {
            if (!actor.visible)
                continue;

            const monitor = Main.layoutManager.findMonitorForActor(actor);
            if (monitor && monitor.index !== monitorIndex)
                continue;

            const height = actor.height || actor.get_preferred_height(-1)[1];
            if (height > maxHeight)
                maxHeight = height;
        }

        if (maxHeight <= 0 && Main.layoutManager.panelBox?.visible)
            maxHeight = Main.layoutManager.panelBox.height;

        return Math.round(maxHeight);
    }

    /**
     * Applies or clears top margin on Overview’s search entry bin to avoid panel overlap.
     */
    updateOverviewPadding(enable) {
        for (const widget of this._paddedOverviewWidgets) {
            try {
                if (typeof widget.set_style === 'function')
                    widget.set_style(null);
                else
                    widget.translation_y = 0;
            } catch {}
        }
        this._paddedOverviewWidgets.clear();

        if (!enable || !this._ext._overviewUiGroupPadding || !Main.overview.visible)
            return;

        const controls = Main.overview._overview?._controls;
        if (!controls)
            return;

        const primaryOffsetPx = this._getPanelHeightForMonitor(Main.layoutManager.primaryIndex);
        if (primaryOffsetPx <= 0)
            return;

        const searchBin = controls._searchEntryBin ?? controls._searchEntry?.get_parent();
        if (searchBin && typeof searchBin.set_style === 'function') {
            searchBin.set_style(`margin-top: ${primaryOffsetPx}px;`);
            this._paddedOverviewWidgets.add(searchBin);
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
     * Disconnects all signals, destroys temporary actors, and cleans up state for this handler.
     */
    destroy() {
        for (const actor of this._pendingWindowActors) {
            try { actor.disconnectObject(this); } catch {}
        }
        this._pendingWindowActors.clear();
        this.updateOverviewPadding(false);
        this.setPendingFocusWindow(null);
        try { Main.overview.disconnectObject(this); } catch {}
    }
}
