import Clutter from 'gi://Clutter';
import Meta from 'gi://Meta';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import { safe, WorkspaceSwitchBaseHandler } from './desktop-helper.js';

/** Workspace Switch (`clone`): attaches non-reactive panel clones inside each sliding `WorkspaceGroup`. */
export class WorkspaceSwitchCloneHandler extends WorkspaceSwitchBaseHandler {
    constructor(ext) {
        super(ext);
        this._wsClones = new Set();
    }

    /** Cleans up Desktop Mode state and disables panel subtree reactivity during workspace switch. */
    apply() {
        this._ext._desktopHandler?.onLeave?.();
        this._ext._desktopHandler?.disableAllPanelSubtrees?.();
    }

    /** Attaches non-reactive panel clones inside each sliding `WorkspaceGroup` when Overview is closed. */
    _onSwitchStart(switchData) {
        if (!Main.overview.visible) this._attachClones(switchData);
    }

    /** Clears tracked workspace clone references after `WorkspaceAnimationController` finishes. */
    _onSwitchPostFinish() { this._wsClones.clear(); }

    /** Creates and stacks panel clones above `wsGroup._background` on monitors with visible panels. */
    _attachClones(switchData) {
        if (!switchData?.monitors) return;
        const panels = [...this._ext._managedPanels.keys()];
        for (const monitorGroup of switchData.monitors) {
            const mon = monitorGroup._monitor ?? Main.layoutManager.monitors?.[monitorGroup._monitorIndex ?? monitorGroup.monitorIndex ?? 0];
            for (const wsGroup of monitorGroup._workspaceGroups ?? []) {
                let anchor = wsGroup._background?.get_parent() === wsGroup ? wsGroup._background : null;
                for (const child of wsGroup.get_children()) {
                    if (child === wsGroup._background || (child instanceof Meta.WindowActor && this._ext._isDesktopWindow(child.get_meta_window())))
                        anchor = child;
                }
                for (const actor of panels) {
                    if (!actor.visible) continue;
                    const actorMon = Main.layoutManager.findMonitorForActor(actor);
                    if (actorMon && mon && actorMon.index !== mon.index) continue;
                    const targetMon = actorMon ?? mon;
                    const [ax, ay] = actor.get_transformed_position();
                    const clone = new Clutter.Clone({
                        source: actor,
                        x: targetMon ? Math.round((Number.isFinite(ax) ? ax : actor.x) - targetMon.x) : 0,
                        y: targetMon ? Math.round((Number.isFinite(ay) ? ay : actor.y) - targetMon.y) : 0,
                        width: Math.round(actor.width > 0 ? actor.width : (targetMon?.width ?? 0)),
                        height: Math.round(actor.height),
                    });
                    wsGroup.add_child(clone);
                    this._wsClones.add(clone);
                    clone.connect('destroy', () => this._wsClones.delete(clone));
                    anchor ? wsGroup.set_child_above_sibling(clone, anchor) : wsGroup.set_child_below_sibling(clone, null);
                    anchor = clone;
                }
            }
        }
        this._ext._setPanelOpacity(0);
    }

    /** Destroys any active workspace panel clones and resets switch state. */
    destroy() {
        for (const clone of this._wsClones) safe(() => clone.destroy());
        this._wsClones.clear();
        super.destroy();
    }
}
