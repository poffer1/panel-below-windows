import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import { OverviewBaseHandler, safe } from './desktop-helper.js';

/** Overview Mode (`ui-group`): keeps real panels in `uiGroup` above Overview with optional search padding. */
export class OverviewUiGroupHandler extends OverviewBaseHandler {
    constructor(ext) {
        super(ext);
        this._paddedOverviewWidgets = new Set();
    }

    /** Connects `Main.overview` `showing`/`hidden` signals to move panels on top and restore on close. */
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
                if (pending) this._activateIfUnfocused(pending);
                if (!this._ext._isSwitchingWorkspace) this._ext._restorePanelOpacity();
                this._ext._syncManagedPanels();
                this._ext._applyMode('desktop');
            },
            this
        );
    }

    /** Returns `false` (`ui-group` mode uses the real panel rather than workspace clones). */
    isWorkspaceCloneActive() { return false; }

    /** Restores panel opacity and re-applies the active mode after `overview-mode` changes. */
    onOverviewModeChanged() {
        if (!this._ext._isSwitchingWorkspace) {
            this._ext._restorePanelOpacity();
            this._ext._applyMode(this._ext._getActiveMode());
        }
    }

    /** Toggles Overview search-bar top margin when `overview-ui-group-padding` changes. */
    onOverviewPaddingChanged() { this.updateOverviewPadding(Main.overview.visible && this._ext._overviewUiGroupPadding); }
    /** Recalculates Overview search-bar top margin when monitor configuration changes. */
    onMonitorsChanged() { if (Main.overview.visible) this.updateOverviewPadding(this._ext._overviewUiGroupPadding); }
    /** Recalculates Overview search-bar top margin when panel height changes. */
    onPanelAllocationChanged() { if (Main.overview.visible) this.updateOverviewPadding(this._ext._overviewUiGroupPadding); }

    /** Restores panels to `uiGroup` at full opacity and applies Overview search-bar padding. */
    apply() {
        this._ext._desktopHandler?.onLeave?.();
        this._ext._restorePanelOpacity();
        this._ext._restorePanelsToUiGroup(false);
        this.updateOverviewPadding(this._ext._overviewUiGroupPadding);
    }

    /** Returns the maximum visible panel height in pixels on `monitorIndex`. */
    _getPanelHeightForMonitor(monitorIndex = Main.layoutManager.primaryIndex) {
        let maxHeight = 0;
        for (const [actor] of this._ext._managedPanels) {
            if (!actor.visible) continue;
            const monitor = Main.layoutManager.findMonitorForActor(actor);
            if (monitor && monitor.index !== monitorIndex) continue;
            maxHeight = Math.max(maxHeight, actor.height || actor.get_preferred_height(-1)[1]);
        }
        if (maxHeight <= 0 && Main.layoutManager.panelBox?.visible)
            maxHeight = Main.layoutManager.panelBox.height;
        return Math.round(maxHeight);
    }

    /** Applies or clears `margin-top` on `_searchEntryBin` based on primary panel height. */
    updateOverviewPadding(enable) {
        for (const widget of this._paddedOverviewWidgets)
            safe(() => typeof widget.set_style === 'function' ? widget.set_style(null) : (widget.translation_y = 0));
        this._paddedOverviewWidgets.clear();

        if (!enable || !this._ext._overviewUiGroupPadding || !Main.overview.visible) return;
        const controls = Main.overview._overview?._controls;
        const primaryOffsetPx = controls ? this._getPanelHeightForMonitor(Main.layoutManager.primaryIndex) : 0;
        if (primaryOffsetPx <= 0) return;

        const searchBin = controls._searchEntryBin ?? controls._searchEntry?.get_parent();
        if (searchBin && typeof searchBin.set_style === 'function') {
            searchBin.set_style(`margin-top: ${primaryOffsetPx}px;`);
            this._paddedOverviewWidgets.add(searchBin);
        }
    }

    /** Clears pending focus tracking, Overview padding, and `Main.overview` signal listeners. */
    destroy() {
        this._destroyFocusTracking();
        this.updateOverviewPadding(false);
        safe(() => Main.overview.disconnectObject(this));
    }
}
