import { WorkspaceSwitchBaseHandler } from './desktop-helper.js';

/** Workspace Switch (`reparent`): keeps real panels in `uiGroup` above sliding workspaces. */
export class WorkspaceSwitchReparentHandler extends WorkspaceSwitchBaseHandler {
    apply() {
        this._ext._desktopHandler?.onLeave?.();
        this._ext._desktopHandler?.restoreAllPanelSubtrees?.();
        this._ext._restorePanelOpacity();
        this._ext._restorePanelsToUiGroup(false);
    }
}
