import Meta from 'gi://Meta';
import GLib from 'gi://GLib';
import Gio from 'gi://Gio';
import St from 'gi://St';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import { Extension, InjectionManager } from 'resource:///org/gnome/shell/extensions/extension.js';

import { DesktopModeHandler as PureDesktopHandler } from './src/desktop.js';
import { DesktopCloneBelowHandler } from './src/desktop-clone-below.js';
import {
    getWindowGroup,
    isPanelActor,
    reparentActor,
    setPanelContainersReactive,
} from './src/desktop-helper.js';
import { OverviewUiGroupHandler } from './src/overview-ui-group.js';
import { OverviewWorkspaceCloneHandler } from './src/overview-workspace-clone.js';
import { OverviewPanelBelowWindowsHandler } from './src/overview-panel-below-windows.js';
import { WorkspaceSwitchReparentHandler } from './src/workspace-switch-reparent.js';
import { WorkspaceSwitchCloneHandler } from './src/workspace-switch-clone.js';
import { WorkspaceSwitchBelowWindowsHandler } from './src/workspace-switch-below-windows.js';

/**
 * Returns true when the active Desktop Mode uses a panel clone (`clone-below`).
 */
function isCloneDesktopMode(mode) {
    return mode === 'clone-below';
}

export default class PanelBelowWindowsExtension extends Extension {
    /**
     * Initializes the extension: loads GSettings, instantiates the mode handlers
     * (Desktop, Overview, WorkspaceSwitch), discovers existing panel actors,
     * applies the initial display mode, and connects listeners for settings,
     * panel box layout changes, window stacking, workspace switches, and monitors.
     *
     * Called by: GNOME Shell Extension System (lifecycle).
     */
    enable() {
        this._settings = this.getSettings();
        this._desktopMode = this._settings.get_string('desktop-mode');
        this._workspaceSwitchMode = this._settings.get_string('workspace-switch-mode');
        this._workspaceSwitchStationaryBg = this._settings.get_boolean('workspace-switch-stationary-bg');
        this._overviewMode = this._settings.get_string('overview-mode');
        this._overviewUiGroupPadding = this._settings.get_boolean('overview-ui-group-padding');

        this._modeSyncIdleId = 0;
        this._inputSyncIdleId = 0;
        this._managedPanels = new Map(); // actor -> { origParent, origStruts, origInputRegion, origReactive }
        this._trackedButtons = new Set();
        this._injectionManager = new InjectionManager();

        this._desktopHandler = this._createDesktopHandler(this._desktopMode);
        this._overviewHandler = this._createOverviewHandler(this._overviewMode);
        this._workspaceSwitchHandler = this._createWorkspaceSwitchHandler(this._workspaceSwitchMode);

        this._settings.connectObject(
            'changed::desktop-mode', () => {
                this._desktopMode = this._settings.get_string('desktop-mode');
                this._desktopHandler?.destroy();
                this._restorePanelsToUiGroup(false);
                if (!this._isOverviewWorkspaceCloneActive() && !this._isSwitchingWorkspace)
                    this._restorePanelOpacity();
                this._desktopHandler = this._createDesktopHandler(this._desktopMode);
                this._desktopHandler.init(this._injectionManager);
                this._syncManagedPanels();
                this._applyMode(this._getActiveMode());
            },
            'changed::workspace-switch-mode', () => {
                const prevMode = this._workspaceSwitchMode;
                this._workspaceSwitchMode = this._settings.get_string('workspace-switch-mode');
                if (prevMode !== this._workspaceSwitchMode) {
                    this._workspaceSwitchHandler?.destroy();
                    this._wsSwitchInjectionManager?.clear();
                    this._workspaceSwitchHandler = this._createWorkspaceSwitchHandler(this._workspaceSwitchMode);
                    this._workspaceSwitchHandler.init(this._wsSwitchInjectionManager);
                }
                if (!this._isSwitchingWorkspace) {
                    if (!this._isOverviewWorkspaceCloneActive())
                        this._restorePanelOpacity();
                    this._scheduleModeSync();
                }
            },
            'changed::workspace-switch-stationary-bg', () => {
                this._workspaceSwitchStationaryBg = this._settings.get_boolean('workspace-switch-stationary-bg');
            },
            'changed::overview-mode', () => {
                const prevMode = this._overviewMode;
                this._overviewMode = this._settings.get_string('overview-mode');
                if (prevMode !== this._overviewMode) {
                    this._overviewHandler?.destroy();
                    this._overviewInjectionManager?.clear();
                    this._overviewHandler = this._createOverviewHandler(this._overviewMode);
                    this._overviewHandler.init(this._overviewInjectionManager);
                }
                this._overviewHandler.onOverviewModeChanged();
            },
            'changed::overview-ui-group-padding', () => {
                this._overviewUiGroupPadding = this._settings.get_boolean('overview-ui-group-padding');
                this._overviewHandler.onOverviewPaddingChanged();
            },
            this
        );

        this._syncManagedPanels();
        this._overviewInjectionManager = new InjectionManager();
        this._wsSwitchInjectionManager = new InjectionManager();
        this._desktopHandler.init(this._injectionManager);
        this._overviewHandler.init(this._overviewInjectionManager);
        this._workspaceSwitchHandler.init(this._wsSwitchInjectionManager);
        this._applyMode(this._getActiveMode());

        // Re-sync clickable button regions whenever panel widgets are added, removed, or resized
        for (const box of [Main.panel?._leftBox, Main.panel?._centerBox, Main.panel?._rightBox]) {
            box?.connectObject(
                'child-added', () => this._scheduleInputRegionSync(),
                'child-removed', () => this._scheduleInputRegionSync(),
                'notify::allocation', () => this._scheduleInputRegionSync(),
                this
            );
        }

        // Window & stacking signals
        global.display.connectObject(
            'notify::focus-window', () => this._scheduleModeSync(),
            'window-created', (_d, win) => {
                if (!this._desktopHandler.onWindowCreated(win))
                    this._overviewHandler.onWindowCreated(win);
            },
            'restacked', () => {
                this._desktopHandler.onRestacked();
                this._scheduleModeSync();
            },
            this
        );

        const windowGroup = getWindowGroup();
        windowGroup?.connectObject(
            'child-added', () => {
                this._desktopHandler.onWindowGroupChildAdded();
            },
            this
        );

        global.window_manager.connectObject(
            'switch-workspace', () => this._scheduleModeSync(),
            this
        );

        Main.layoutManager.connectObject(
            'monitors-changed', () => {
                if (!this._isOverviewWorkspaceCloneActive() && !this._isSwitchingWorkspace)
                    this._restorePanelOpacity();
                this._desktopHandler.onMonitorsChanged();
                this._syncManagedPanels();
                this._overviewHandler.onMonitorsChanged();
                this._scheduleModeSync();
            },
            this
        );

        Main.layoutManager.uiGroup.connectObject(
            'child-added', () => {
                if (this._getActiveMode() === 'desktop')
                    this._desktopHandler.onUiGroupChildAdded();
                else
                    this._scheduleInputRegionSync();
            },
            this
        );

        Main.layoutManager._backgroundGroup?.connectObject(
            'notify::allocation', () => this._scheduleModeSync(),
            this
        );

        const theme = St.ThemeContext.get_for_stage(global.stage).get_theme();
        const userConfigDir = Gio.File.new_for_path(
            GLib.build_filenamev([GLib.get_user_config_dir(), this.uuid])
        );
        this._defaultCssFile = this.dir.get_child('stylesheet.css');
        this._userCssFile = userConfigDir.get_child('stylesheet.css');
        this._activeCssFile = this._userCssFile.query_exists(null)
            ? this._userCssFile
            : this._defaultCssFile;

        if (theme && this._activeCssFile === this._userCssFile) {
            try {
                theme.unload_stylesheet(this._defaultCssFile);
                theme.load_stylesheet(this._userCssFile);
            } catch (e) {
                logError(e, 'Failed to load user stylesheet.css');
            }
        }

        GLib.mkdir_with_parents(userConfigDir.get_path(), 0o755);
        this._cssMonitor = userConfigDir.monitor_directory(Gio.FileMonitorFlags.NONE, null);
        this._cssMonitor.connectObject(
            'changed', (_monitor, file, _otherFile, eventType) => {
                if (file?.get_basename() !== 'stylesheet.css')
                    return;

                if (eventType === Gio.FileMonitorEvent.CHANGES_DONE_HINT ||
                    eventType === Gio.FileMonitorEvent.CREATED ||
                    eventType === Gio.FileMonitorEvent.DELETED) {
                    this._reloadStylesheet();
                }
            },
            this
        );
    }

    /**
     * Reloads `stylesheet.css` into the active `St.Theme` when edited externally (e.g., by prefs.js)
     * and schedules an input region refresh in case margins or radii changed.
     */
    _reloadStylesheet() {
        const theme = St.ThemeContext.get_for_stage(global.stage).get_theme();
        if (!theme)
            return;

        const nextFile = this._userCssFile?.query_exists(null)
            ? this._userCssFile
            : this._defaultCssFile;

        try {
            if (this._activeCssFile)
                theme.unload_stylesheet(this._activeCssFile);
            if (nextFile)
                theme.load_stylesheet(nextFile);

            this._activeCssFile = nextFile;
            this._scheduleInputRegionSync();
        } catch (e) {
            logError(e, 'Failed to reload stylesheet.css');
        }
    }

    /**
     * Cleans up the extension: cancels pending idle callbacks, destroys mode handlers,
     * reverts method overrides via InjectionManager, disconnects all signal listeners,
     * untracks button input regions, and restores panels to their original parents and chrome state.
     *
     * Called by: GNOME Shell Extension System (lifecycle).
     */
    disable() {
        if (this._modeSyncIdleId) {
            GLib.source_remove(this._modeSyncIdleId);
            this._modeSyncIdleId = 0;
        }

        if (this._inputSyncIdleId) {
            GLib.source_remove(this._inputSyncIdleId);
            this._inputSyncIdleId = 0;
        }

        if (this._cssMonitor) {
            this._cssMonitor.disconnectObject(this);
            this._cssMonitor.cancel();
            this._cssMonitor = null;
        }

        const theme = St.ThemeContext.get_for_stage(global.stage).get_theme();
        if (theme && this._activeCssFile === this._userCssFile) {
            try {
                theme.unload_stylesheet(this._userCssFile);
            } catch {
                // Ignore if already unloaded
            }
        }
        this._defaultCssFile = null;
        this._userCssFile = null;
        this._activeCssFile = null;

        this._desktopHandler?.destroy();
        this._overviewHandler?.destroy();
        this._workspaceSwitchHandler?.destroy();

        this._overviewInjectionManager?.clear();
        this._overviewInjectionManager = null;
        this._wsSwitchInjectionManager?.clear();
        this._wsSwitchInjectionManager = null;
        this._injectionManager?.clear();
        this._injectionManager = null;

        this._restorePanelOpacity();
        this._untrackAllButtons();

        for (const obj of [
            this._settings,
            global.display,
            getWindowGroup(),
            global.window_manager,
            Main.layoutManager,
            Main.layoutManager.uiGroup,
            Main.layoutManager._backgroundGroup,
            Main.panel?._leftBox,
            Main.panel?._centerBox,
            Main.panel?._rightBox,
            ...this._managedPanels.keys(),
        ]) {
            try {
                obj?.disconnectObject(this);
            } catch {
                // Ignore destroyed actors
            }
        }

        this._restorePanelsToUiGroup(true);
        this._managedPanels.clear();
        this._desktopHandler = null;
        this._overviewHandler = null;
        this._workspaceSwitchHandler = null;
        this._settings = null;
    }

    // -------------------------------------------------------------------------
    // Mode Resolution & Transitions
    // -------------------------------------------------------------------------

    /**
     * Returns true if a horizontal workspace-switch animation is currently in progress.
     *
     * Called by: All modes (internally in `extension.js` via `_getActiveMode`, settings/monitor listeners,
     * and `overview.js` during overview hide and mode changes).
     */
    get _isSwitchingWorkspace() {
        return this._workspaceSwitchHandler?.isSwitching ?? false;
    }

    /**
     * Returns true if the Activities Overview is visible and configured to render
     * cloned panels inside workspace previews (`workspace-clone` mode).
     *
     * Called by: All modes (internally in `extension.js` for input/opacity checks,
     * `desktop-clone.js` in `syncInputPre`, and `workspace-switch.js` in `_finishWorkspaceSwitch`).
     */
    _createOverviewHandler(mode) {
        if (mode === 'ui-group-below-windows')
            return new OverviewPanelBelowWindowsHandler(this);
        if (mode === 'workspace-clone')
            return new OverviewWorkspaceCloneHandler(this);
        return new OverviewUiGroupHandler(this);
    }

    /**
     * Returns true when Overview is open in `workspace-clone` mode.
     */
    _isOverviewWorkspaceCloneActive() {
        return this._overviewHandler?.isWorkspaceCloneActive() ?? false;
    }

    /**
     * Returns true when Overview is actively animating in `ui-group-below-windows` mode.
     */
    _isOverviewUiGroupCloneActive() {
        return this._overviewHandler?.isUiGroupBelowWindowsActive?.() ?? false;
    }

    /**
     * Returns true when the current shell state renders panels via `Clutter.Clone` actors.
     */
    _isCloneDrivenMode() {
        const mode = this._getActiveMode();
        return (mode === 'desktop' && isCloneDesktopMode(this._desktopMode)) ||
            this._isOverviewWorkspaceCloneActive() ||
            this._isOverviewUiGroupCloneActive();
    }

    /**
     * Determines the current shell visual context in priority order:
     * `'overview'` -> `'workspace-switch'` -> `'desktop'`.
     *
     * Called by: All modes (`extension.js` coordinator, `desktop.js`, `desktop-clone.js`,
     * and `overview.js`).
     */
    _createWorkspaceSwitchHandler(mode) {
        if (mode === 'reparent-below-windows')
            return new WorkspaceSwitchBelowWindowsHandler(this);
        if (mode === 'clone')
            return new WorkspaceSwitchCloneHandler(this);
        return new WorkspaceSwitchReparentHandler(this);
    }

    /**
     * Instantiates the Desktop Mode handler matching `mode`.
     */
    _createDesktopHandler(mode) {
        if (mode === 'clone-below')
            return new DesktopCloneBelowHandler(this);
        return new PureDesktopHandler(this);
    }

    /**
     * Returns the current high-level shell state (`workspace-switch`, `overview`, or `desktop`).
     */
    _getActiveMode() {
        if (Main.overview.visible)
            return 'overview';
        if (this._isSwitchingWorkspace)
            return 'workspace-switch';
        return 'desktop';
    }

    /**
     * Debounces mode re-evaluation by queuing a low-priority GLib idle callback,
     * preventing redundant layout and stacking updates during rapid shell events.
     *
     * Called by: All modes (`extension.js` signal listeners, `desktop.js`, `desktop-clone.js`,
     * and `workspace-switch.js` on `_finishWorkspaceSwitch`).
     */
    _scheduleModeSync() {
        if (this._modeSyncIdleId)
            return;

        this._modeSyncIdleId = GLib.idle_add(GLib.PRIORITY_LOW, () => {
            this._modeSyncIdleId = 0;
            this._applyMode(this._getActiveMode());
            return GLib.SOURCE_REMOVE;
        });
    }

    /**
     * Delegates panel positioning and visibility to the active mode handler
     * (`overview`, `workspace-switch`, or `desktop`), then queues an input-region refresh.
     *
     * Called by: All modes (`extension.js` coordinator, `overview.js` on showing/hidden/mode change,
     * and `workspace-switch.js` on `_prepareWorkspaceSwitch`).
     */
    _applyMode(mode) {
        if (this._modeSyncIdleId) {
            GLib.source_remove(this._modeSyncIdleId);
            this._modeSyncIdleId = 0;
        }

        switch (mode) {
            case 'overview':
                this._overviewHandler.apply();
                break;
            case 'workspace-switch':
                this._workspaceSwitchHandler.apply();
                break;
            case 'desktop':
            default:
                this._desktopHandler.apply();
                break;
        }
        this._scheduleInputRegionSync();
    }

    /**
     * Sets the opacity (0–255) on all managed panel actors (and `panelBox` when
     * `USE_CLONE` is active), canceling any in-progress opacity transitions first.
     *
     * Called by: Desktop Clone (`desktop-clone.js`), Overview (`overview.js` in `workspace-clone` mode),
     * and Workspace Switch (`workspace-switch.js` in `attachWorkspaceSwitchClones`).
     */
    _setPanelOpacity(opacity) {
        for (const [actor] of this._managedPanels) {
            try {
                actor.remove_transition('opacity');
                actor.opacity = opacity;
            } catch {
                // Ignore destroyed actors
            }
        }
        if ((isCloneDesktopMode(this._desktopMode) || this._isOverviewUiGroupCloneActive()) &&
            Main.layoutManager.panelBox) {
            try {
                Main.layoutManager.panelBox.remove_transition('opacity');
                Main.layoutManager.panelBox.opacity = opacity;
            } catch {
                // Ignore destroyed panelBox
            }
        }
    }

    /**
     * Convenience helper that restores full visibility (opacity = 255) to all managed panels.
     *
     * Called by: Overview (`overview.js`), Workspace Switch (`workspace-switch.js`),
     * and `extension.js` (settings/monitor changes & `disable`).
     */
    _restorePanelOpacity() {
        this._setPanelOpacity(255);
    }

    // -------------------------------------------------------------------------
    // Panel Discovery & Chrome State
    // -------------------------------------------------------------------------

    /**
     * Identifies whether a `Meta.Window` represents a desktop background/icon layer
     * (such as `Meta.WindowType.DESKTOP` or DING desktop icons) so panels can stack above it.
     *
     * Called by: Desktop (`desktop.js`), Desktop Clone (`desktop-clone.js`),
     * and Overview (`overview.js` in `_activateIfUnfocused`).
     */
    _isDesktopWindow(metaWindow) {
        if (!metaWindow)
            return false;

        if (metaWindow.get_window_type() === Meta.WindowType.DESKTOP)
            return true;

        const title = metaWindow.get_title() || '';
        const wmClass = (metaWindow.get_wm_class() || '').toLowerCase();
        const appId = (metaWindow.get_gtk_application_id() || '').toLowerCase();

        return (
            title.startsWith('@!') ||
            wmClass.includes('ding') ||
            appId.includes('ding') ||
            appId.includes('desktopicons')
        );
    }

    /**
     * Scans `Main.layoutManager` tracked actors, `uiGroup`, and `windowGroup` to find
     * all primary and multi-monitor panel containers matching `isPanelActor`.
     *
     * Called by: Internally in `extension.js` (`_syncManagedPanels`).
     */
    _discoverPanelActors() {
        const found = new Set();
        const windowGroup = getWindowGroup();
        const candidates = [
            Main.layoutManager.panelBox,
            ...Main.layoutManager._trackedActors.map(t => t.actor),
            ...(Main.layoutManager.uiGroup?.get_children() ?? []),
            ...(windowGroup?.get_children() ?? []),
        ];

        const useClone = isCloneDesktopMode(this._desktopMode);
        for (const actor of candidates) {
            if (isPanelActor(actor, useClone))
                found.add(actor);
        }

        return found;
    }

    /**
     * Reconciles `_managedPanels` with currently active panel actors: cleans up removed panels,
     * records original parent/strut/input metadata for newly discovered panels, and disables
     * their container reactivity and window struts so windows can overlap them freely.
     *
     * Called by: Desktop (`desktop.js`), Desktop Clone (`desktop-clone.js`),
     * Overview (`overview.js`), and `extension.js` (`enable` & `monitors-changed`).
     */
    _syncManagedPanels() {
        const lm = Main.layoutManager;
        const currentActors = this._discoverPanelActors();

        for (const [actor] of this._managedPanels) {
            if (!currentActors.has(actor)) {
                try {
                    actor.disconnectObject(this);
                } catch {
                    // Already finalized
                }
                this._desktopHandler?.onPanelUntracked?.(actor);
                this._managedPanels.delete(actor);
            }
        }

        for (const actor of currentActors) {
            if (!this._managedPanels.has(actor)) {
                const idx = lm._findActor(actor);
                const tracked = idx !== -1 ? lm._trackedActors[idx] : null;
                this._managedPanels.set(actor, {
                    origParent: actor.get_parent() || lm.uiGroup,
                    origStruts: tracked ? tracked.affectsStruts : true,
                    origInputRegion: tracked ? tracked.affectsInputRegion : true,
                    origReactive: actor.reactive,
                });

                actor.connectObject(
                    'notify::allocation', () => {
                        if (this._getActiveMode() === 'desktop')
                            this._scheduleModeSync();
                        else
                            this._overviewHandler.onPanelAllocationChanged();
                        this._scheduleInputRegionSync();
                    },
                    'destroy', () => this._managedPanels.delete(actor),
                    this
                );
            }

            setPanelContainersReactive(actor, false);
            this._setActorChromeProps(actor, {
                affectsStruts: false,
                affectsInputRegion: false,
            });
        }
    }

    /**
     * Updates `affectsStruts` and/or `affectsInputRegion` flags for a tracked actor in
     * `Main.layoutManager._trackedActors` and queues a stage input/workarea region recalculation.
     *
     * Called by: Internally in `extension.js` (`_syncManagedPanels`, `_syncInputRegions`,
     * and `_restorePanelsToUiGroup`).
     */
    // Mutate _trackedActors directly: removeChrome/addChrome reparents actors into uiGroup and alters Z-order.
    _setActorChromeProps(actor, { affectsStruts, affectsInputRegion }) {
        const lm = Main.layoutManager;
        const idx = lm._findActor(actor);
        if (idx === -1)
            return;

        const tracked = lm._trackedActors[idx];
        let changed = false;

        if (affectsStruts !== undefined && tracked.affectsStruts !== affectsStruts) {
            tracked.affectsStruts = affectsStruts;
            changed = true;
        }

        if (affectsInputRegion !== undefined && tracked.affectsInputRegion !== affectsInputRegion) {
            tracked.affectsInputRegion = affectsInputRegion;
            changed = true;
        }

        if (changed)
            lm._queueUpdateRegions();
    }

    // -------------------------------------------------------------------------
    // Input Region Management (Button-Only Click Handling)
    // -------------------------------------------------------------------------

    /**
     * Collects the exact set of visible, reactive panel buttons that should capture pointer input,
     * allowing clicks on empty panel background space to pass straight through to windows/desktop.
     *
     * Called by: Internally in `extension.js` (`_syncInputRegions`, which delegates overrides to
     * `desktop.js` / `desktop-clone.js` via `collectInteractiveWidgets()`).
     */
    _collectInteractiveWidgets() {
        const customWidgets = this._desktopHandler?.collectInteractiveWidgets?.();
        if (customWidgets)
            return customWidgets;

        if (this._isOverviewWorkspaceCloneActive() || this._isOverviewUiGroupCloneActive())
            return new Set();

        const widgets = new Set();

        for (const box of [Main.panel?._leftBox, Main.panel?._centerBox, Main.panel?._rightBox]) {
            if (!box)
                continue;

            for (const child of box.get_children()) {
                if (child.visible && child.reactive)
                    widgets.add(child);
            }
        }

        for (const [panelActor] of this._managedPanels) {
            if (panelActor === Main.layoutManager.panelBox)
                continue;

            const stack = [panelActor];
            while (stack.length > 0) {
                const node = stack.pop();
                if (!node.visible)
                    continue;

                const style = (node.style_class || '').toLowerCase();
                if (node.reactive && style.includes('panel-button')) {
                    widgets.add(node);
                    continue;
                }

                for (const child of node.get_children?.() ?? [])
                    stack.push(child);
            }
        }

        return widgets;
    }

    /**
     * Debounces `_syncInputRegions` via a low-priority GLib idle callback to batch
     * rapid widget visibility or allocation updates into a single region update.
     *
     * Called by: All modes (triggered from `_applyMode` and panel/uiGroup/button listeners in `extension.js`).
     */
    _scheduleInputRegionSync() {
        if (this._inputSyncIdleId)
            return;

        this._inputSyncIdleId = GLib.idle_add(GLib.PRIORITY_LOW, () => {
            this._inputSyncIdleId = 0;
            this._syncInputRegions();
            return GLib.SOURCE_REMOVE;
        });
    }

    /**
     * Synchronizes `Main.layoutManager` actor tracking so only active panel buttons
     * have stage input regions while parent panel containers remain click-through.
     *
     * Called by: All modes (via `_scheduleInputRegionSync` in `extension.js`).
     */
    _syncInputRegions() {
        this._desktopHandler?.syncInputPre?.();

        for (const [actor] of this._managedPanels) {
            setPanelContainersReactive(actor, false);
            this._setActorChromeProps(actor, { affectsInputRegion: false });
        }

        const lm = Main.layoutManager;
        const activeWidgets = this._collectInteractiveWidgets();

        for (const widget of [...this._trackedButtons]) {
            if (!activeWidgets.has(widget)) {
                try {
                    widget.disconnectObject(this);
                    lm._untrackActor(widget);
                } catch {
                    // Widget may already be destroyed
                }
                this._trackedButtons.delete(widget);
            }
        }

        for (const widget of activeWidgets) {
            if (!this._trackedButtons.has(widget)) {
                // Use _trackActor instead of addChrome so panel buttons stay inside their panel box containers.
                lm._trackActor(widget, {
                    affectsStruts: false,
                    affectsInputRegion: true,
                    trackFullscreen: false,
                });

                widget.connectObject(
                    'notify::visible', () => this._scheduleInputRegionSync(),
                    'notify::allocation', () => lm._queueUpdateRegions(),
                    'destroy', () => {
                        this._trackedButtons.delete(widget);
                        lm._queueUpdateRegions();
                    },
                    this
                );

                this._trackedButtons.add(widget);
            }
        }

        lm._queueUpdateRegions();
    }

    /**
     * Removes all tracked panel buttons from `Main.layoutManager` and disconnects
     * their signal listeners during extension teardown.
     *
     * Called by: `extension.js` (`disable`).
     */
    _untrackAllButtons() {
        const lm = Main.layoutManager;
        for (const widget of this._trackedButtons) {
            try {
                widget.disconnectObject(this);
                lm._untrackActor(widget);
            } catch {
                // Ignore destroyed widgets
            }
        }
        this._trackedButtons.clear();
        lm._queueUpdateRegions();
    }

    // -------------------------------------------------------------------------
    // Z-Stacking Helpers
    // -------------------------------------------------------------------------

    /**
     * Moves all managed panels back to their original parent (`uiGroup`), stacks them
     * immediately above `overviewGroup`, and optionally restores their original
     * reactivity, window struts, and input region settings.
     *
     * Called by: Desktop Clone (`desktop-clone.js`), Overview (`overview.js` in `ui-group` mode),
     * Workspace Switch (`workspace-switch.js` in `reparent` mode), and `extension.js` (`disable`).
     */
    _restorePanelsToUiGroup(restoreChromeProps) {
        const uiGroup = Main.layoutManager.uiGroup;
        const overviewGroup = Main.layoutManager.overviewGroup;

        let anchor = overviewGroup?.get_parent() === uiGroup ? overviewGroup : null;

        for (const [actor, meta] of this._managedPanels) {
            try {
                reparentActor(actor, meta.origParent);

                if (actor.get_parent() === uiGroup && anchor) {
                    if (actor.get_previous_sibling() !== anchor)
                        uiGroup.set_child_above_sibling(actor, anchor);
                    anchor = actor;
                }

                if (restoreChromeProps) {
                    setPanelContainersReactive(actor, meta.origReactive);
                    this._setActorChromeProps(actor, {
                        affectsStruts: meta.origStruts,
                        affectsInputRegion: meta.origInputRegion,
                    });
                }
            } catch {
                // Skip destroyed actors during monitor unplug
            }
        }
    }
}
