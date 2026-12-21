import * as Main from 'resource:///org/gnome/shell/ui/main.js';

/**
 * Returns the compositor window group (`global.compositor.get_window_group()`
 * with a fallback to `global.window_group`).
 *
 * Called by: Desktop (`desktop.js`), Desktop Clone (`desktop-clone.js`),
 * and `extension.js` (signal setup, teardown, and panel discovery).
 */
export function getWindowGroup() {
    return global.compositor?.get_window_group?.() ?? global.window_group;
}

/**
 * Determines whether a Clutter actor is a primary or multi-monitor panel
 * container (e.g., `Main.layoutManager.panelBox` or `panelBox*`), handling
 * parent hierarchy checks when `useClone` is enabled.
 *
 * Called by: `extension.js` (`_discoverPanelActors`).
 */
export function isPanelActor(actor, useClone = false) {
    if (!actor)
        return false;

    if (useClone) {
        const panelBox = Main.layoutManager.panelBox;
        const uiGroup = Main.layoutManager.uiGroup;
        const windowGroup = getWindowGroup();

        if (actor === uiGroup || actor === windowGroup || actor === global.stage)
            return false;

        const parent = actor.get_parent();
        if (parent !== uiGroup && parent !== windowGroup)
            return false;

        if (panelBox && actor !== panelBox && actor.contains?.(panelBox))
            return true;

        if (actor === panelBox)
            return true;

        const name = (actor.get_name() || '').toLowerCase();
        return name.includes('panelbox');
    }

    if (actor === Main.layoutManager.panelBox)
        return true;

    const name = (actor.get_name() || '').toLowerCase();
    return name.includes('panelbox');
}

/**
 * Toggles pointer reactivity on a panel container and its inner boxes
 * (`_leftBox`, `_centerBox`, `_rightBox`) so empty panel space can be made click-through.
 *
 * Called by: Desktop Clone (`desktop-clone.js` on `onPanelUntracked`)
 * and `extension.js` (`_syncManagedPanels`, `_syncInputRegions`, `_restorePanelsToUiGroup`).
 */
export function setPanelContainersReactive(panelActor, reactive) {
    panelActor.reactive = reactive;

    if (panelActor === Main.layoutManager.panelBox && Main.panel) {
        Main.panel.reactive = reactive;
        if (Main.panel._leftBox)
            Main.panel._leftBox.reactive = reactive;
        if (Main.panel._centerBox)
            Main.panel._centerBox.reactive = reactive;
        if (Main.panel._rightBox)
            Main.panel._rightBox.reactive = reactive;
    }
}

/**
 * Safely moves a Clutter actor from its current parent to `targetParent`
 * if both exist and differ.
 *
 * Called by: Desktop (`desktop.js` in `enforceStackOrder`)
 * and `extension.js` (`_restorePanelsToUiGroup`).
 */
export function reparentActor(actor, targetParent) {
    if (!actor || !targetParent)
        return;

    const parent = actor.get_parent();
    if (parent === targetParent)
        return;

    if (parent)
        parent.remove_child(actor);
    targetParent.add_child(actor);
}

/**
 * Aligns a `Clutter.Clone` to its source actor using parent-local integer coordinates
 * so subpixel rounding or parent group offsets never cause blur or drift.
 */
export function syncCloneGeometry(actor, clone) {
    const parent = clone?.get_parent();
    if (!parent)
        return;

    const [tx, ty] = actor.get_transformed_position();
    const [ok, lx, ly] = parent.transform_stage_point(tx, ty);
    const x = Math.round(ok && Number.isFinite(lx) ? lx : (Number.isFinite(tx) ? tx : actor.x));
    const y = Math.round(ok && Number.isFinite(ly) ? ly : (Number.isFinite(ty) ? ty : actor.y));
    if (Number.isFinite(x) && Number.isFinite(y))
        clone.set_position(x, y);

    const w = Math.round(actor.width);
    const h = Math.round(actor.height);
    if (Number.isFinite(w) && Number.isFinite(h) && w > 0 && h > 0) {
        if (clone.width !== w || clone.height !== h)
            clone.set_size(w, h);
    }
    clone.visible = actor.visible;
}

/**
 * Recursively disables `reactive` and clears `hover` across `rootActor`'s subtree,
 * recording modified nodes in `disabledSet` so they can be restored later.
 */
export function disableSubtreeReactivity(rootActor, disabledSet) {
    const stack = [rootActor];
    while (stack.length > 0) {
        const node = stack.pop();
        if (node.reactive) {
            node.reactive = false;
            disabledSet.add(node);
        }
        if (node.hover)
            node.hover = false;

        for (const child of node.get_children?.() ?? [])
            stack.push(child);
    }
}

/**
 * Restores `reactive = true` on all nodes recorded in `disabledSet` and clears the set.
 */
export function restoreSubtreeReactivity(disabledSet) {
    for (const node of disabledSet) {
        try {
            node.reactive = true;
        } catch {
            // Ignore destroyed actor
        }
    }
    disabledSet.clear();
}
