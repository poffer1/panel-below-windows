import Meta from 'gi://Meta';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import { WorkspaceAnimationController } from 'resource:///org/gnome/shell/ui/workspaceAnimation.js';

/** Executes `fn` inside a `try/catch` block, ignoring errors from disposed Clutter actors. */
export const safe = fn => { try { fn(); } catch {} };

/** Returns the compositor window group (`global.compositor.get_window_group()` with fallback). */
export function getWindowGroup() {
    return global.compositor?.get_window_group?.() ?? global.window_group;
}

/** Returns true if `actor` is `Main.layoutManager.panelBox` or a multi-monitor `panelBox` container. */
export function isPanelActor(actor, useClone = false) {
    if (!actor)
        return false;
    if (useClone) {
        const { uiGroup } = Main.layoutManager;
        const wg = getWindowGroup();
        if (actor === uiGroup || actor === wg || actor === global.stage)
            return false;
        const parent = actor.get_parent();
        if (parent !== uiGroup && parent !== wg)
            return false;
        if (Main.layoutManager.panelBox && actor !== Main.layoutManager.panelBox && actor.contains?.(Main.layoutManager.panelBox))
            return true;
    }
    return actor === Main.layoutManager.panelBox ||
        (actor.get_name() || '').toLowerCase().includes('panelbox');
}

/** Toggles pointer `reactive` on `panelActor` and `Main.panel` inner boxes so empty space passes clicks through. */
export function setPanelContainersReactive(panelActor, reactive) {
    panelActor.reactive = reactive;
    if (panelActor === Main.layoutManager.panelBox && Main.panel) {
        Main.panel.reactive = reactive;
        for (const box of [Main.panel._leftBox, Main.panel._centerBox, Main.panel._rightBox]) {
            if (box) box.reactive = reactive;
        }
    }
}

/** Moves `actor` from its current parent to `targetParent` if both exist and differ. */
export function reparentActor(actor, targetParent) {
    if (!actor || !targetParent)
        return;
    const parent = actor.get_parent();
    if (parent === targetParent)
        return;
    parent?.remove_child(actor);
    targetParent.add_child(actor);
}

/** Places `actors` inside `windowGroup` immediately above `_backgroundGroup` and any desktop-icon windows. */
export function stackAboveDesktop(windowGroup, actors, ignoreSet, isDesktopFn) {
    const bgGroup = Main.layoutManager._backgroundGroup;
    let anchor = bgGroup?.get_parent() === windowGroup ? bgGroup : null;
    for (const child of windowGroup.get_children()) {
        if (ignoreSet.has(child)) continue;
        if (child === bgGroup || (child instanceof Meta.WindowActor && isDesktopFn(child.get_meta_window())))
            anchor = child;
    }
    for (const actor of actors) {
        if (actor?.get_parent() !== windowGroup) continue;
        if (anchor) {
            if (actor.get_previous_sibling() !== anchor)
                windowGroup.set_child_above_sibling(actor, anchor);
        } else if (windowGroup.get_first_child() !== actor) {
            windowGroup.set_child_below_sibling(actor, null);
        }
        anchor = actor;
    }
}

/** Aligns `clone` position, size, and visibility to `actor` in parent-local integer coordinates. */
export function syncCloneGeometry(actor, clone) {
    const parent = clone?.get_parent();
    if (!parent) return;
    const [tx, ty] = actor.get_transformed_position();
    const [ok, lx, ly] = parent.transform_stage_point(tx, ty);
    const x = Math.round(ok && Number.isFinite(lx) ? lx : (Number.isFinite(tx) ? tx : actor.x));
    const y = Math.round(ok && Number.isFinite(ly) ? ly : (Number.isFinite(ty) ? ty : actor.y));
    if (Number.isFinite(x) && Number.isFinite(y))
        clone.set_position(x, y);
    const w = Math.round(actor.width);
    const h = Math.round(actor.height);
    if (w > 0 && h > 0 && (clone.width !== w || clone.height !== h))
        clone.set_size(w, h);
    clone.visible = actor.visible;
}

/** Recursively disables `reactive` and clears `hover` across `rootActor`, recording modified nodes in `disabledSet`. */
export function disableSubtreeReactivity(rootActor, disabledSet) {
    const stack = [rootActor];
    while (stack.length > 0) {
        const node = stack.pop();
        if (node.reactive) { node.reactive = false; disabledSet.add(node); }
        if (node.hover) node.hover = false;
        for (const child of node.get_children?.() ?? []) stack.push(child);
    }
}

/** Restores `reactive = true` on all actors recorded in `disabledSet` and clears the set. */
export function restoreSubtreeReactivity(disabledSet) {
    for (const node of disabledSet) safe(() => { node.reactive = true; });
    disabledSet.clear();
}

/** Shared base handler for Overview modes: defers focus on windows opened during Overview. */
export class OverviewBaseHandler {
    constructor(ext) {
        this._ext = ext;
        this._pendingFocusWindow = null;
        this._pendingWindowActors = new Set();
    }

    /** Tracks newly created normal windows so focus is deferred until Overview finishes closing. */
    onWindowCreated(metaWindow) {
        if (metaWindow.get_window_type() !== Meta.WindowType.NORMAL) return;
        if (Main.overview.visible) this.setPendingFocusWindow(metaWindow);
        const actor = metaWindow.get_compositor_private();
        if (!actor) return;
        this._pendingWindowActors.add(actor);
        actor.connectObject(
            'first-frame', () => {
                this._pendingWindowActors.delete(actor);
                safe(() => actor.disconnectObject(this));
                Main.overview.visible ? this.setPendingFocusWindow(metaWindow) : this._activateIfUnfocused(metaWindow);
            },
            'destroy', () => this._pendingWindowActors.delete(actor),
            this
        );
    }

    /** Stores `metaWindow` as the pending window to focus once Overview closes. */
    setPendingFocusWindow(metaWindow) {
        safe(() => this._pendingFocusWindow?.disconnectObject(this));
        this._pendingFocusWindow = metaWindow;
        metaWindow?.connectObject('unmanaging', () => this.setPendingFocusWindow(null), this);
    }

    /** Activates `metaWindow` if no normal window holds focus or the window demands attention. */
    _activateIfUnfocused(metaWindow) {
        if (!metaWindow || metaWindow.has_focus()) return;
        const focused = global.display.focus_window;
        if (!focused || this._ext._isDesktopWindow(focused) || metaWindow.demands_attention)
            Main.activateWindow(metaWindow);
    }

    /** Disconnects all pending window actor and focus listeners. */
    _destroyFocusTracking() {
        for (const actor of this._pendingWindowActors) safe(() => actor.disconnectObject(this));
        this._pendingWindowActors.clear();
        this.setPendingFocusWindow(null);
    }
}

/** Shared base handler for Workspace Switch modes: manages `WorkspaceAnimationController` lifecycle hooks. */
export class WorkspaceSwitchBaseHandler {
    constructor(ext) {
        this._ext = ext;
        this._isSwitchingWorkspace = false;
    }

    /** Returns true while a workspace-switch animation is in progress. */
    get isSwitching() { return this._isSwitchingWorkspace; }

    /** Overrides `_prepareWorkspaceSwitch` and `_finishWorkspaceSwitch` via `InjectionManager`. */
    init(injectionManager) {
        const handler = this;
        injectionManager.overrideMethod(WorkspaceAnimationController.prototype, '_prepareWorkspaceSwitch', original => function (...args) {
            handler._isSwitchingWorkspace = true;
            handler._ext._applyMode('workspace-switch');
            const res = original.apply(this, args);
            handler._onSwitchStart?.(this._switchData);
            return res;
        });
        injectionManager.overrideMethod(WorkspaceAnimationController.prototype, '_finishWorkspaceSwitch', original => function (...args) {
            try {
                handler._onSwitchPreFinish?.();
                return original.apply(this, args);
            } finally {
                handler._onSwitchPostFinish?.();
                handler._isSwitchingWorkspace = false;
                const nextMode = handler._ext._getActiveMode();
                if (!handler._ext._isOverviewWorkspaceCloneActive())
                    handler._ext._restorePanelOpacity();
                handler._ext._applyMode(nextMode);
            }
        });
    }

    /** Resets workspace-switch state when the handler is destroyed. */
    destroy() { this._isSwitchingWorkspace = false; }
}
