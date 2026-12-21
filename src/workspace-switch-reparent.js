import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import { WorkspaceAnimationController } from 'resource:///org/gnome/shell/ui/workspaceAnimation.js';

/**
 * Workspace Switch handler for `'reparent'` ("Panel on top").
 *
 * Restores real panels into `Main.layoutManager.uiGroup` above sliding
 * workspaces with zero `Clutter.Clone` actors.
 */
export class WorkspaceSwitchReparentHandler {
    constructor(ext) {
        this._ext = ext;
        this._isSwitchingWorkspace = false;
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
                handler._isSwitchingWorkspace = true;
                handler._ext._applyMode('workspace-switch');
                return original.apply(this, args);
            }
        );

        injectionManager.overrideMethod(
            WorkspaceAnimationController.prototype,
            '_finishWorkspaceSwitch',
            original => function (...args) {
                try {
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
        this._ext._restorePanelOpacity();
        this._ext._restorePanelsToUiGroup(false);
    }

    /**
     * Disconnects all signals, destroys temporary actors, and cleans up state for this handler.
     */
    destroy() {
        this._isSwitchingWorkspace = false;
    }
}
