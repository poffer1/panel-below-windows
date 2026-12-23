import Clutter from 'gi://Clutter';
import Meta from 'gi://Meta';
import St from 'gi://St';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import { getWindowGroup, reparentActor, safe, WorkspaceSwitchBaseHandler } from './desktop-helper.js';

/** Workspace Switch (`reparent-below-windows`): stacks real panels between cloned wallpapers and sliding windows. */
export class WorkspaceSwitchBelowWindowsHandler extends WorkspaceSwitchBaseHandler {
    constructor(ext) {
        super(ext);
        this._wsSwitchBgLayer = null;
        this._wsSwitchBgClones = [];
        this._transparentMonitorGroups = [];
    }

    /** Cleans up Desktop Mode hover/clones and restores panel subtree reactivity. */
    apply() {
        this._ext._desktopHandler?.onLeave?.();
        this._ext._desktopHandler?.restoreAllPanelSubtrees?.();
    }

    /** Builds sliding or stationary wallpaper layers below the panel when workspace switch begins. */
    _onSwitchStart(switchData) {
        if (!Main.overview.visible)
            this._ext._workspaceSwitchStationaryBg ? this._applyStationaryBg(switchData) : this._applySlidingBg(switchData);
    }

    /** Restores original workspace backgrounds and destroys `_wsSwitchBgLayer` before switch finishes. */
    _onSwitchPreFinish() { this._clearBgLayer(); }

    /** Creates `_wsSwitchBgLayer` below the lowest `monitorGroup` in `uiGroup`. */
    _createBgLayer(uiGroup, switchData) {
        this._clearBgLayer();
        this._ext._restorePanelOpacity();
        const lowestMonitorGroup = uiGroup.get_children().find(c => switchData.monitors.includes(c)) ?? null;
        this._wsSwitchBgLayer = new Clutter.Actor({
            reactive: false, clip_to_allocation: true, x: 0, y: 0,
            width: global.stage.width, height: global.stage.height,
        });
        uiGroup.add_child(this._wsSwitchBgLayer);
        if (lowestMonitorGroup) uiGroup.set_child_below_sibling(this._wsSwitchBgLayer, lowestMonitorGroup);
    }

    /** Reparents visible managed panels into `uiGroup` directly above `_wsSwitchBgLayer`. */
    _stackPanelsAboveBgLayer(uiGroup) {
        let anchor = this._wsSwitchBgLayer;
        for (const [actor] of this._ext._managedPanels) {
            if (!actor.visible) continue;
            reparentActor(actor, uiGroup);
            uiGroup.set_child_above_sibling(actor, anchor);
            anchor = actor;
        }
    }

    /** Resolves the monitor index for `monitorGroup` across GNOME Shell versions. */
    _getMonitorIndex(monitorGroup) {
        return monitorGroup._monitorIndex ?? monitorGroup._monitor?.index ?? monitorGroup.monitorIndex ?? Main.layoutManager.findIndexForActor(monitorGroup);
    }

    /** Returns true if `monitorGroup` has no visible managed panel and should remain untouched. */
    _isStaticMonitor(monitorGroup) {
        const monIdx = this._getMonitorIndex(monitorGroup);
        for (const [actor] of this._ext._managedPanels) {
            if (!actor.visible) continue;
            const actorMon = Main.layoutManager.findMonitorForActor(actor);
            if (!actorMon || actorMon.index === monIdx) return false;
        }
        return true;
    }

    /** Makes `monitorGroup` transparent and adds a monitor-clipped gap container to `_wsSwitchBgLayer`. */
    _createMonitorClip(monitorGroup) {
        monitorGroup.set_style('background-color: transparent;');
        this._transparentMonitorGroups.push(monitorGroup);
        const mon = monitorGroup._monitor ?? Main.layoutManager.monitors?.[this._getMonitorIndex(monitorGroup)];
        const monClip = new St.Widget({
            reactive: false, clip_to_allocation: true, style_class: 'workspace-animation',
            x: Math.round(mon?.x ?? monitorGroup.x),
            y: Math.round(mon?.y ?? monitorGroup.y),
            width: Math.round(mon?.width ?? (monitorGroup.width || global.stage.width)),
            height: Math.round(mon?.height ?? (monitorGroup.height || global.stage.height)),
        });
        this._wsSwitchBgLayer.add_child(monClip);
        return { mon, monClip };
    }

    /** Clones sliding workspace backgrounds into per-monitor clips beneath the stationary real panels. */
    _applySlidingBg(switchData) {
        const uiGroup = Main.layoutManager.uiGroup;
        if (!uiGroup || !switchData?.monitors?.length) return;
        this._createBgLayer(uiGroup, switchData);

        for (const monitorGroup of switchData.monitors) {
            if (this._isStaticMonitor(monitorGroup)) continue;
            const { mon, monClip } = this._createMonitorClip(monitorGroup);

            for (const wsGroup of monitorGroup._workspaceGroups ?? []) {
                if (!wsGroup.workspace) continue;
                const bgLayers = [
                    ...(wsGroup._background ? [wsGroup._background] : []),
                    ...wsGroup.get_children().filter(c => c !== wsGroup._background && c instanceof Meta.WindowActor && this._ext._isDesktopWindow(c.get_meta_window())),
                ];
                if (!bgLayers.length) continue;

                const clones = bgLayers.map(src => {
                    const origOpacity = src.opacity;
                    src.opacity = 0;
                    const clone = new Clutter.Clone({ source: src, reactive: false });
                    monClip.add_child(clone);
                    return { src, clone, origOpacity };
                });

                const syncLayers = () => safe(() => {
                    const [wx, wy] = wsGroup.get_transformed_position();
                    const [ww, wh] = wsGroup.get_transformed_size();
                    for (const { src, clone } of clones) {
                        let [tx, ty] = src.has_allocation?.() ? src.get_transformed_position() : [wx, wy];
                        let [tw, th] = src.has_allocation?.() ? src.get_transformed_size() : [ww, wh];
                        if (!Number.isFinite(tx) || !Number.isFinite(ty)) [tx, ty] = [wx, wy];
                        if (!Number.isFinite(tw) || tw <= 0) tw = mon?.width ?? ww;
                        if (!Number.isFinite(th) || th <= 0) th = mon?.height ?? wh;
                        if (![tx, ty, tw, th].every(Number.isFinite) || tw <= 0 || th <= 0) continue;
                        clone.set_position(Math.round(tx - monClip.x), Math.round(ty - monClip.y));
                        clone.set_size(Math.round(tw), Math.round(th));
                        clone.visible = wsGroup.visible && src.visible;
                    }
                });

                for (const { src } of clones) src.connectObject('notify::allocation', syncLayers, this);
                for (const sig of ['notify::allocation', 'notify::x', 'notify::y', 'notify::translation-x', 'notify::translation-y', 'notify::scale-x', 'notify::scale-y', 'notify::visible'])
                    wsGroup.connectObject(sig, syncLayers, this);
                for (const sig of ['notify::allocation', 'notify::x', 'notify::translation-x'])
                    wsGroup.get_parent()?.connectObject(sig, syncLayers, this);
                for (const sig of ['notify::x', 'notify::y', 'notify::translation-x', 'notify::translation-y'])
                    monitorGroup.connectObject(sig, syncLayers, this);

                syncLayers();
                this._wsSwitchBgClones.push({ clones, wsGroup, monitorGroup });
            }
        }
        this._stackPanelsAboveBgLayer(uiGroup);
    }

    /** Clones the active workspace background into a stationary per-monitor clip beneath the panel. */
    _applyStationaryBg(switchData) {
        const uiGroup = Main.layoutManager.uiGroup;
        if (!uiGroup || !switchData?.monitors?.length) return;
        this._createBgLayer(uiGroup, switchData);
        const activeWsIndex = global.workspace_manager.get_active_workspace_index();

        for (const monitorGroup of switchData.monitors) {
            if (this._isStaticMonitor(monitorGroup)) continue;
            const { monClip } = this._createMonitorClip(monitorGroup);
            const wsGroups = monitorGroup._workspaceGroups ?? [];
            const stationaryWsGroup = wsGroups.find(g => g.workspace?.index() === activeWsIndex) ?? wsGroups[0];

            const clones = [];
            for (const wsGroup of wsGroups) {
                const bg = wsGroup._background;
                if (!bg) continue;
                const origOpacity = bg.opacity;
                bg.opacity = 0;
                const clone = wsGroup === stationaryWsGroup
                    ? new Clutter.Clone({ source: bg, reactive: false, x: 0, y: 0, width: monClip.width, height: monClip.height })
                    : null;
                if (clone) monClip.add_child(clone);
                clones.push({ src: bg, clone, origOpacity });
            }
            if (clones.length && stationaryWsGroup)
                this._wsSwitchBgClones.push({ clones, wsGroup: stationaryWsGroup, monitorGroup });
        }
        this._stackPanelsAboveBgLayer(uiGroup);
    }

    /** Restores background opacities, `monitorGroup` styles, and destroys `_wsSwitchBgLayer`. */
    _clearBgLayer() {
        const wg = getWindowGroup();
        if (wg && !wg.visible) wg.visible = true;
        const bgGroup = Main.layoutManager._backgroundGroup;
        if (bgGroup && !bgGroup.visible) bgGroup.visible = true;

        for (const { clones, wsGroup, monitorGroup } of this._wsSwitchBgClones) {
            safe(() => wsGroup.get_parent()?.disconnectObject(this));
            safe(() => wsGroup.disconnectObject(this));
            safe(() => monitorGroup.disconnectObject(this));
            safe(() => monitorGroup.set_style(null));
            for (const item of clones) {
                safe(() => item.src?.disconnectObject(this));
                safe(() => { if (item.src) item.src.opacity = item.origOpacity ?? 255; });
                safe(() => item.clone?.destroy());
            }
        }
        this._wsSwitchBgClones = [];
        for (const mg of this._transparentMonitorGroups) safe(() => mg.set_style(null));
        this._transparentMonitorGroups = [];
        safe(() => this._wsSwitchBgLayer?.destroy());
        this._wsSwitchBgLayer = null;
    }

    /** Clears temporary background layers and resets workspace-switch state. */
    destroy() {
        this._clearBgLayer();
        super.destroy();
    }
}
