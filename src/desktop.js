import { getWindowGroup, reparentActor, stackAboveDesktop } from './desktop-helper.js';

/** Desktop Mode (`reparent`): reparents real panels into `windowGroup` above wallpaper/desktop icons. */
export class DesktopModeHandler {
    constructor(ext) { this._ext = ext; }
    init() {}
    onLeave() {}
    onMonitorsChanged() {}
    destroy() {}
    collectInteractiveWidgets() { return null; }

    apply() {
        this._ext._syncManagedPanels();
        this.enforceStackOrder();
    }

    onWindowCreated(metaWindow) {
        if (!this._ext._isDesktopWindow(metaWindow))
            return false;
        if (this._ext._getActiveMode() === 'desktop')
            this.enforceStackOrder();
        this._ext._scheduleModeSync();
        return true;
    }

    onRestacked() {
        if (this._ext._getActiveMode() === 'desktop')
            this.enforceStackOrder();
    }

    onWindowGroupChildAdded() {
        if (this._ext._getActiveMode() === 'desktop')
            this.enforceStackOrder();
    }

    onUiGroupChildAdded() {
        this._ext._syncManagedPanels();
        this._ext._scheduleModeSync();
    }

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
