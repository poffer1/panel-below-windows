import { getWindowGroup, reparentActor, stackAboveDesktop } from './desktop-helper.js';

/** Desktop Mode (`reparent`): reparents real panels into `windowGroup` above wallpaper/desktop icons. */
export class DesktopModeHandler {
    constructor(ext) { this._ext = ext; }
    /** No-op lifecycle hook for direct reparenting initialization. */
    init() {}
    /** No-op lifecycle hook when leaving Desktop Mode. */
    onLeave() {}
    /** No-op lifecycle hook on monitor configuration changes. */
    onMonitorsChanged() {}
    /** No-op cleanup hook when the handler is destroyed. */
    destroy() {}
    /** Returns `null` so `extension.js` uses standard real-panel button input tracking. */
    collectInteractiveWidgets() { return null; }

    /** Syncs managed panels and enforces Desktop Mode Z-order. */
    apply() {
        this._ext._syncManagedPanels();
        this.enforceStackOrder();
    }

    /** Restacks panels immediately if a newly created window is a desktop-icon window. */
    onWindowCreated(metaWindow) {
        if (!this._ext._isDesktopWindow(metaWindow))
            return false;
        if (this._ext._getActiveMode() === 'desktop')
            this.enforceStackOrder();
        this._ext._scheduleModeSync();
        return true;
    }

    /** Re-applies panel Z-order whenever Mutter restacks windows in Desktop Mode. */
    onRestacked() {
        if (this._ext._getActiveMode() === 'desktop')
            this.enforceStackOrder();
    }

    /** Re-applies panel Z-order when a child actor is added to `windowGroup`. */
    onWindowGroupChildAdded() {
        if (this._ext._getActiveMode() === 'desktop')
            this.enforceStackOrder();
    }

    /** Re-discovers multi-monitor panels in `uiGroup` and schedules a mode sync. */
    onUiGroupChildAdded() {
        this._ext._syncManagedPanels();
        this._ext._scheduleModeSync();
    }

    /** Reparents managed panels into `windowGroup` above `_backgroundGroup` and desktop-icon windows. */
    enforceStackOrder() {
        const mode = this._ext._getActiveMode();
        if (mode !== 'desktop' && !(mode === 'overview' && this._ext._overviewMode === 'workspace-clone'))
            return;
        const windowGroup = getWindowGroup();
        if (!windowGroup) return;
        const panels = [...this._ext._managedPanels.keys()];
        for (const actor of panels) reparentActor(actor, windowGroup);
        stackAboveDesktop(windowGroup, panels, this._ext._managedPanels, w => this._ext._isDesktopWindow(w));
    }
}
