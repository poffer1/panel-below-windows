import Clutter from 'gi://Clutter';
import Meta from 'gi://Meta';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import { WorkspaceAnimationController } from 'resource:///org/gnome/shell/ui/workspaceAnimation.js';

/**
 * Workspace Switch handler for `'clone'` ("Panel in workspace").
 *
 * Hides the real panels (`opacity = 0`) and attaches a non-reactive `Clutter.Clone`
 * inside each sliding `WorkspaceGroup` above `wsGroup._background` and below windows.
 */
export class WorkspaceSwitchCloneHandler {
    constructor(ext) {
        this._ext = ext;
        this._isSwitchingWorkspace = false;
        this._wsClones = new Set();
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
                if (!Main.overview.visible)
                    handler._attachClones(this._switchData);
                return result;
            }
        );

        injectionManager.overrideMethod(
            WorkspaceAnimationController.prototype,
            '_finishWorkspaceSwitch',
            original => function (...args) {
                try {
                    return original.apply(this, args);
                } finally {
                    handler._wsClones.clear();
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
        this._ext._desktopHandler?.disableAllPanelSubtrees?.();
    }

    /**
     * Attaches non-reactive panel clones inside each sliding `WorkspaceGroup` above its background.
     */
    _attachClones(switchData) {
        if (!switchData?.monitors)
            return;

        const panels = [...this._ext._managedPanels.keys()];

        for (const monitorGroup of switchData.monitors) {
            const mon = monitorGroup._monitor ??
                Main.layoutManager.monitors?.[monitorGroup.monitorIndex ?? 0];

            for (const wsGroup of monitorGroup._workspaceGroups ?? []) {
                let anchor = wsGroup._background?.get_parent() === wsGroup
                    ? wsGroup._background
                    : null;

                for (const child of wsGroup.get_children()) {
                    const isDesktop = child instanceof Meta.WindowActor &&
                        this._ext._isDesktopWindow(child.get_meta_window());
                    if (child === wsGroup._background || isDesktop)
                        anchor = child;
                }

                for (const actor of panels) {
                    if (!actor.visible)
                        continue;

                    const actorMon = Main.layoutManager.findMonitorForActor(actor);
                    if (actorMon && mon && actorMon.index !== mon.index)
                        continue;

                    const targetMon = actorMon ?? mon;
                    const [ax, ay] = actor.get_transformed_position();
                    const srcX = Number.isFinite(ax) ? ax : actor.x;
                    const srcY = Number.isFinite(ay) ? ay : actor.y;
                    const localX = targetMon ? Math.round(srcX - targetMon.x) : 0;
                    const localY = targetMon ? Math.round(srcY - targetMon.y) : 0;
                    const w = Math.round(actor.width > 0 ? actor.width : (targetMon?.width ?? 0));
                    const h = Math.round(actor.height);

                    const clone = new Clutter.Clone({
                        source: actor,
                        x: localX,
                        y: localY,
                        width: w,
                        height: h,
                    });

                    wsGroup.add_child(clone);
                    this._wsClones.add(clone);
                    clone.connect('destroy', () => this._wsClones.delete(clone));
                    if (anchor)
                        wsGroup.set_child_above_sibling(clone, anchor);
                    else
                        wsGroup.set_child_below_sibling(clone, null);
                    anchor = clone;
                }
            }
        }

        this._ext._setPanelOpacity(0);
    }

    /**
     * Disconnects all signals, destroys temporary actors, and cleans up state for this handler.
     */
    _clearClones() {
        for (const clone of this._wsClones) {
            try { clone.destroy(); } catch {}
        }
        this._wsClones = new Set();
    }

    destroy() {
        this._clearClones();
        this._isSwitchingWorkspace = false;
    }
}
