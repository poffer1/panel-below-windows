import Meta from 'gi://Meta';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';

import {
    getWindowGroup,
    reparentActor,
} from './desktop-helper.js';

export class DesktopModeHandler {
    constructor(ext) {
        this._ext = ext;
    }

    /**
     * Lifecycle hook for handler initialization (no-op for direct reparenting).
     *
     * Called by: `extension.js` (`enable`).
     */
    init() {}

    /**
     * Syncs managed panels and reparents them into `windowGroup` immediately
     * above the wallpaper and any desktop-icon windows.
     *
     * Called by: `extension.js` (`_applyMode` when entering `'desktop'` mode).
     */
    apply() {
        this._ext._syncManagedPanels();
        this.enforceStackOrder();
    }

    /**
     * Lifecycle hook invoked when transitioning out of Desktop Mode.
     *
     * Called by: Overview (`overview.js`) and Workspace Switch (`workspace-switch.js`).
     */
    onLeave() {}

    /**
     * Restacks panels immediately if a newly created window is a desktop-icon
     * window (e.g., DING), ensuring the panel stays above desktop icons.
     *
     * Called by: `extension.js` (`global.display::window-created`).
     */
    onWindowCreated(metaWindow) {
        if (this._ext._isDesktopWindow(metaWindow)) {
            if (this._ext._getActiveMode() === 'desktop')
                this.enforceStackOrder();
            this._ext._scheduleModeSync();
            return true;
        }
        return false;
    }

    /**
     * Re-applies panel Z-order whenever GNOME Shell restacks windows in Desktop Mode.
     *
     * Called by: `extension.js` (`global.display::restacked`).
     */
    onRestacked() {
        if (this._ext._getActiveMode() === 'desktop')
            this.enforceStackOrder();
    }

    /**
     * Re-applies panel Z-order when a new actor is added to `windowGroup`.
     *
     * Called by: `extension.js` (`windowGroup::child-added`).
     */
    onWindowGroupChildAdded() {
        if (this._ext._getActiveMode() === 'desktop')
            this.enforceStackOrder();
    }

    /**
     * Lifecycle hook invoked on monitor configuration changes.
     *
     * Called by: `extension.js` (`Main.layoutManager::monitors-changed`).
     */
    onMonitorsChanged() {}

    /**
     * Discovers newly added multi-monitor panels in `uiGroup` and schedules a mode sync.
     *
     * Called by: `extension.js` (`Main.layoutManager.uiGroup::child-added` in `'desktop'` mode).
     */
    onUiGroupChildAdded() {
        this._ext._syncManagedPanels();
        this._ext._scheduleModeSync();
    }

    /**
     * Returns `null` so `extension.js` uses standard real-panel button input tracking.
     *
     * Called by: `extension.js` (`_collectInteractiveWidgets`).
     */
    collectInteractiveWidgets() {
        return null; // Use standard panel button collection in extension.js
    }

    /**
     * Reparents all managed panels into `windowGroup` and places them directly above
     * `_backgroundGroup` and any `Meta.WindowType.DESKTOP` / DING actors, below normal windows.
     *
     * Called by: `desktop.js` (`apply`, `onWindowCreated`, `onRestacked`, `onWindowGroupChildAdded`)
     * and Overview (`overview.js` in `'workspace-clone'` mode).
     */
    enforceStackOrder() {
        const mode = this._ext._getActiveMode();
        if (mode !== 'desktop' && !(mode === 'overview' && this._ext._overviewMode === 'workspace-clone'))
            return;

        const windowGroup = getWindowGroup();
        if (!windowGroup)
            return;

        const bgGroup = Main.layoutManager._backgroundGroup;

        for (const [actor] of this._ext._managedPanels)
            reparentActor(actor, windowGroup);

        let anchor = bgGroup?.get_parent() === windowGroup ? bgGroup : null;

        for (const child of windowGroup.get_children()) {
            if (this._ext._managedPanels.has(child))
                continue;

            const isDesktop = child instanceof Meta.WindowActor &&
                this._ext._isDesktopWindow(child.get_meta_window());

            if (child === bgGroup || isDesktop)
                anchor = child;
        }

        for (const [panel] of this._ext._managedPanels) {
            if (panel.get_parent() !== windowGroup)
                continue;

            if (anchor) {
                if (panel.get_previous_sibling() !== anchor)
                    windowGroup.set_child_above_sibling(panel, anchor);
            } else if (windowGroup.get_first_child() !== panel) {
                windowGroup.set_child_below_sibling(panel, null);
            }

            anchor = panel;
        }
    }

    /**
     * Cleans up resources when the extension is disabled.
     *
     * Called by: `extension.js` (`disable`).
     */
    destroy() {}
}
