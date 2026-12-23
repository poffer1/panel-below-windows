import Clutter from 'gi://Clutter';
import Meta from 'gi://Meta';
import St from 'gi://St';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import { WorkspaceAnimationController } from 'resource:///org/gnome/shell/ui/workspaceAnimation.js';

import {
    getWindowGroup,
    reparentActor,
} from './desktop-helper.js';

/**
 * Workspace Switch handler for `'reparent-below-windows'` ("Panel stationary below windows").
 *
 * Inserts `_wsSwitchBgLayer` below `monitorGroup` in `uiGroup` for workspace wallpapers
 * (sliding clones or a stationary active background when `workspace-switch-stationary-bg`
 * is enabled) and stacks the real panel between `_wsSwitchBgLayer` and sliding windows.
 */
export class WorkspaceSwitchBelowWindowsHandler {
    constructor(ext) {
        this._ext = ext;
        this._isSwitchingWorkspace = false;
        this._wsSwitchBgLayer = null;
        this._wsSwitchBgClones = [];
        this._hiddenSwitchBackgrounds = [];
        this._transparentMonitorGroups = [];
    }

    get isSwitching() {
        return this._isSwitchingWorkspace;
    }

    /**
     * Registers GNOME Shell signal listeners and `InjectionManager` method overrides for this mode.
     */
    init(injectionManager) {
        const handler = this;

        injectionManager.overrideMethod(
            WorkspaceAnimationController.prototype,
            '_prepareWorkspaceSwitch',
            original => function (...args) {
                const result = original.apply(this, args);
                handler._isSwitchingWorkspace = true;
                handler._ext._applyMode('workspace-switch');
                if (!Main.overview.visible) {
                    if (handler._ext._workspaceSwitchStationaryBg)
                        handler._applyStationaryBg(this._switchData);
                    else
                        handler._applySlidingBg(this._switchData);
                }
                return result;
            }
        );

        injectionManager.overrideMethod(
            WorkspaceAnimationController.prototype,
            '_finishWorkspaceSwitch',
            original => function (...args) {
                try {
                    handler._clearBgLayer();
                    return original.apply(this, args);
                } finally {
                    handler._isSwitchingWorkspace = false;
                    const nextMode = handler._ext._getActiveMode();
                    if (!handler._ext._isOverviewWorkspaceCloneActive())
                        handler._ext._restorePanelOpacity();
                    handler._ext._applyMode(nextMode);
                }
            }
        );
    }

    /**
     * Applies this mode’s scene-graph stacking, visibility, and layout rules.
     */
    apply() {
        this._ext._desktopHandler?.onLeave?.();
        this._ext._desktopHandler?.restoreAllPanelSubtrees?.();
    }

    /**
     * Creates `_wsSwitchBgLayer` below `monitorGroup` in `uiGroup` and hides `windowGroup`.
     */
    _createBgLayer(uiGroup, switchData) {
        this._clearBgLayer();
        this._ext._restorePanelOpacity();

        // Keep windowGroup visible so monitors excluded from switchData.monitors
        // (when workspaces-only-on-primary is true) continue showing their live
        // wallpaper and windows instead of a blank grey screen.

        let lowestMonitorGroup = null;
        for (const child of uiGroup.get_children()) {
            if (switchData.monitors.includes(child)) {
                lowestMonitorGroup = child;
                break;
            }
        }

        this._wsSwitchBgLayer = new Clutter.Actor({
            reactive: false,
            clip_to_allocation: true,
            x: 0,
            y: 0,
            width: global.stage.width,
            height: global.stage.height,
        });
        uiGroup.add_child(this._wsSwitchBgLayer);
        if (lowestMonitorGroup)
            uiGroup.set_child_below_sibling(this._wsSwitchBgLayer, lowestMonitorGroup);
    }

    /**
     * Reparents managed panels into `uiGroup` directly above `_wsSwitchBgLayer`.
     */
    _stackPanelsAboveBgLayer(uiGroup) {
        let anchor = this._wsSwitchBgLayer;
        for (const [actor] of this._ext._managedPanels) {
            if (!actor.visible)
                continue;
            reparentActor(actor, uiGroup);
            uiGroup.set_child_above_sibling(actor, anchor);
            anchor = actor;
        }
    }
    /**
     * Clones sliding workspace backgrounds into `_wsSwitchBgLayer` beneath the stationary real panels.
     */
    _isStaticMonitor(monitorGroup) {
        const monIdx = monitorGroup._monitorIndex ??
            monitorGroup._monitor?.index ??
            Main.layoutManager.findIndexForActor(monitorGroup);
        for (const [actor] of this._ext._managedPanels) {
            if (!actor.visible)
                continue;
            const actorMon = Main.layoutManager.findMonitorForActor(actor);
            if (!actorMon || actorMon.index === monIdx)
                return false;
        }
        return true;
    }

    _applySlidingBg(switchData) {
        const uiGroup = Main.layoutManager.uiGroup;
        if (!uiGroup || !switchData?.monitors?.length)
            return;

        this._createBgLayer(uiGroup, switchData);

        for (const monitorGroup of switchData.monitors) {
            if (this._isStaticMonitor(monitorGroup))
                continue;

            monitorGroup.set_style('background-color: transparent;');
            this._transparentMonitorGroups.push(monitorGroup);

            const mon = monitorGroup._monitor ??
                Main.layoutManager.monitors?.[monitorGroup.monitorIndex ?? 0];
            const monClip = new St.Widget({
                reactive: false,
                clip_to_allocation: true,
                style_class: 'workspace-animation',
                x: mon ? Math.round(mon.x) : Math.round(monitorGroup.x),
                y: mon ? Math.round(mon.y) : Math.round(monitorGroup.y),
                width: mon ? Math.round(mon.width) : Math.round(monitorGroup.width || global.stage.width),
                height: mon ? Math.round(mon.height) : Math.round(monitorGroup.height || global.stage.height),
            });
            this._wsSwitchBgLayer.add_child(monClip);

            for (const wsGroup of monitorGroup._workspaceGroups ?? []) {
                if (!wsGroup.workspace)
                    continue;

                const bgLayers = [];
                if (wsGroup._background)
                    bgLayers.push(wsGroup._background);

                for (const child of wsGroup.get_children()) {
                    if (child !== wsGroup._background &&
                        child instanceof Meta.WindowActor &&
                        this._ext._isDesktopWindow(child.get_meta_window())) {
                        bgLayers.push(child);
                    }
                }

                if (bgLayers.length === 0)
                    continue;

                const clones = bgLayers.map(src => {
                    const origOpacity = src.opacity;
                    src.opacity = 0;
                    const clone = new Clutter.Clone({ source: src, reactive: false });
                    monClip.add_child(clone);
                    return { src, clone, origOpacity };
                });

                const syncLayers = () => {
                    try {
                        const [wx, wy] = wsGroup.get_transformed_position();
                        const [ww, wh] = wsGroup.get_transformed_size();
                        for (const { src, clone } of clones) {
                            let [tx, ty] = src.has_allocation?.()
                                ? src.get_transformed_position()
                                : [wx, wy];
                            let [tw, th] = src.has_allocation?.()
                                ? src.get_transformed_size()
                                : [ww, wh];

                            if (!Number.isFinite(tx) || !Number.isFinite(ty)) {
                                tx = wx;
                                ty = wy;
                            }
                            if (!Number.isFinite(tw) || tw <= 0)
                                tw = mon?.width ?? ww;
                            if (!Number.isFinite(th) || th <= 0)
                                th = mon?.height ?? wh;

                            if (!Number.isFinite(tx) || !Number.isFinite(ty) ||
                                !Number.isFinite(tw) || !Number.isFinite(th) || tw <= 0 || th <= 0)
                                continue;

                            clone.set_position(
                                Math.round(tx - monClip.x),
                                Math.round(ty - monClip.y)
                            );
                            clone.set_size(Math.round(tw), Math.round(th));
                            clone.visible = wsGroup.visible && src.visible;
                        }
                    } catch {}
                };

                for (const { src } of clones) {
                    src.connectObject('notify::allocation', syncLayers, this);
                }

                wsGroup.connectObject(
                    'notify::allocation', syncLayers,
                    'notify::x', syncLayers,
                    'notify::y', syncLayers,
                    'notify::translation-x', syncLayers,
                    'notify::translation-y', syncLayers,
                    'notify::scale-x', syncLayers,
                    'notify::scale-y', syncLayers,
                    'notify::visible', syncLayers,
                    this
                );
                wsGroup.get_parent()?.connectObject(
                    'notify::allocation', syncLayers,
                    'notify::x', syncLayers,
                    'notify::translation-x', syncLayers,
                    this
                );
                monitorGroup.connectObject(
                    'notify::x', syncLayers,
                    'notify::y', syncLayers,
                    'notify::translation-x', syncLayers,
                    'notify::translation-y', syncLayers,
                    this
                );

                syncLayers();
                this._wsSwitchBgClones.push({ clones, wsGroup, monitorGroup });
            }
        }

        this._stackPanelsAboveBgLayer(uiGroup);
    }

    /**
     * Reparents the active workspace background into `_wsSwitchBgLayer` so wallpaper and panel stay fixed.
     */
    _applyStationaryBg(switchData) {
        const uiGroup = Main.layoutManager.uiGroup;
        if (!uiGroup || !switchData?.monitors?.length)
            return;

        this._createBgLayer(uiGroup, switchData);
        const activeWsIndex = global.workspace_manager.get_active_workspace_index();

        for (const monitorGroup of switchData.monitors) {
            if (this._isStaticMonitor(monitorGroup))
                continue;

            monitorGroup.set_style('background-color: transparent;');
            this._transparentMonitorGroups.push(monitorGroup);

            const monIdx = monitorGroup._monitorIndex ??
                monitorGroup._monitor?.index ??
                monitorGroup.monitorIndex ??
                Main.layoutManager.findIndexForActor(monitorGroup);
            const mon = Main.layoutManager.monitors?.[monIdx];
            const monX = mon ? Math.round(mon.x) : Math.round(monitorGroup.x);
            const monY = mon ? Math.round(mon.y) : Math.round(monitorGroup.y);
            const monW = mon ? Math.round(mon.width) : Math.round(monitorGroup.width || global.stage.width);
            const monH = mon ? Math.round(mon.height) : Math.round(monitorGroup.height || global.stage.height);

            const monClip = new St.Widget({
                reactive: false,
                clip_to_allocation: true,
                style_class: 'workspace-animation',
                x: monX,
                y: monY,
                width: monW,
                height: monH,
            });
            this._wsSwitchBgLayer.add_child(monClip);

            const wsGroups = monitorGroup._workspaceGroups ?? [];
            const stationaryWsGroup =
                wsGroups.find(g => g.workspace?.index() === activeWsIndex) ?? wsGroups[0];

            const clones = [];
            for (const wsGroup of wsGroups) {
                const bg = wsGroup._background;
                if (!bg)
                    continue;

                const origOpacity = bg.opacity;
                bg.opacity = 0;

                if (wsGroup === stationaryWsGroup) {
                    const clone = new Clutter.Clone({
                        source: bg,
                        reactive: false,
                        x: 0,
                        y: 0,
                        width: monW,
                        height: monH,
                    });
                    monClip.add_child(clone);
                    clones.push({ src: bg, clone, origOpacity });
                } else {
                    clones.push({ src: bg, clone: null, origOpacity });
                }
            }

            if (clones.length > 0 && stationaryWsGroup) {
                this._wsSwitchBgClones.push({
                    clones,
                    wsGroup: stationaryWsGroup,
                    monitorGroup,
                });
            }
        }

        this._stackPanelsAboveBgLayer(uiGroup);
    }

    _clearBgLayer() {
        const windowGroup = getWindowGroup();
        if (windowGroup && !windowGroup.visible)
            windowGroup.visible = true;
        const bgGroup = Main.layoutManager._backgroundGroup;
        if (bgGroup && !bgGroup.visible)
            bgGroup.visible = true;

        for (const { clones, wsGroup, monitorGroup } of this._wsSwitchBgClones) {
            try { wsGroup.get_parent()?.disconnectObject(this); } catch {}
            try { wsGroup.disconnectObject(this); } catch {}
            try { monitorGroup.disconnectObject(this); } catch {}
            try { monitorGroup.set_style(null); } catch {}
            for (const item of clones) {
                try {
                    try { item.src?.disconnectObject(this); } catch {}
                    if (item.clone !== undefined) {
                        item.src.opacity = item.origOpacity ?? 255;
                        item.clone?.destroy();
                    } else if (wsGroup.get_parent()) {
                        reparentActor(item.src, wsGroup);
                        item.src.set_position(item.origX, item.origY);
                        if (item.origW > 0 && item.origH > 0)
                            item.src.set_size(item.origW, item.origH);
                        wsGroup.set_child_below_sibling(item.src, null);
                    }
                } catch {}
            }
        }
        this._wsSwitchBgClones = [];

        for (const bg of this._hiddenSwitchBackgrounds) {
            try { bg.visible = true; } catch {}
        }
        this._hiddenSwitchBackgrounds = [];

        for (const monitorGroup of this._transparentMonitorGroups) {
            try { monitorGroup.set_style(null); } catch {}
        }
        this._transparentMonitorGroups = [];

        if (this._wsSwitchBgLayer) {
            try { this._wsSwitchBgLayer.destroy(); } catch {}
            this._wsSwitchBgLayer = null;
        }
    }

    /**
     * Disconnects all signals, destroys temporary actors, and cleans up state for this handler.
     */
    destroy() {
        this._clearBgLayer();
        this._isSwitchingWorkspace = false;
    }
}
