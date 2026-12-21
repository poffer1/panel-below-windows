import Clutter from 'gi://Clutter';
import GLib from 'gi://GLib';
import Meta from 'gi://Meta';
import St from 'gi://St';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';

import {
    disableSubtreeReactivity,
    getWindowGroup,
    reparentActor,
    restoreSubtreeReactivity,
    setPanelContainersReactive,
    syncCloneGeometry,
} from './desktop-helper.js';

export class DesktopCloneBelowHandler {
    constructor(ext) {
        this._ext = ext;
        this._overviewToggleIdleId = 0;
        this._disabledSubtreeNodes = new Set();
        this._hoveredButton = null;
        this._desktopClones = new Map(); // panelActor -> Clutter.Clone
        this._panelBoxConnected = false;
    }

    /**
     * Registers GNOME Shell signal listeners and `InjectionManager` method overrides for this mode.
     */
    init() {}

    /**
     * Applies this mode’s scene-graph stacking, visibility, and layout rules.
     */
    apply() {
        this._ext._syncManagedPanels();
        this._ext._restorePanelsToUiGroup(false);
        this.disableAllPanelSubtrees();
        this._ext._setPanelOpacity(0);
        this.enforceStackOrder();
    }

    /**
     * Cleans up hover/clone state when transitioning out of Desktop Mode.
     */
    onLeave(destroyClones = true) {
        if (this._overviewToggleIdleId) {
            GLib.source_remove(this._overviewToggleIdleId);
            this._overviewToggleIdleId = 0;
        }
        this.clearHoveredButton();
        if (destroyClones)
            this.clearDesktopClones();
    }

    /**
     * Cleans up per-panel state or clones when a managed panel is removed.
     */
    onPanelUntracked(actor) {
        try {
            actor.opacity = 255;
            setPanelContainersReactive(actor, true);
        } catch {
            // Ignore destroyed actor
        }
        const staleClone = this._desktopClones.get(actor);
        if (staleClone) {
            try {
                actor.disconnectObject(this);
            } catch {}
            try {
                staleClone.disconnectObject(this);
                staleClone.destroy();
            } catch {
                // Ignore destroyed clone
            }
            this._desktopClones.delete(actor);
        }
    }

    /**
     * Handles newly created windows (stacking desktop windows or deferring focus until Overview closes).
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
     * Re-enforces panel stacking order when Mutter restacks windows.
     */
    onRestacked() {
        if (this._ext._getActiveMode() === 'desktop')
            this.enforceStackOrder();
    }

    /**
     * Re-enforces panel stacking order when a child actor is added to `windowGroup`.
     */
    onWindowGroupChildAdded() {
        if (this._ext._getActiveMode() === 'desktop')
            this.enforceStackOrder();
    }

    /**
     * Rebuilds or resizes mode-specific actors when monitor configuration changes.
     */
    onMonitorsChanged() {
        this.clearDesktopClones();
    }

    /**
     * Re-discovers managed panels and schedules a mode sync when `uiGroup` children change.
     */
    onUiGroupChildAdded() {
        this._ext._syncManagedPanels();
        this._ext._scheduleModeSync();
    }

    /**
     * Returns an empty `Set` in clone modes so real panel buttons do not duplicate input regions.
     */
    collectInteractiveWidgets() {
        if (this._ext._isCloneDrivenMode?.() ?? this._ext._getActiveMode() === 'desktop')
            return new Set();
        return null;
    }

    /**
     * Disables or restores real panel subtree reactivity before input regions are rebuilt.
     */
    syncInputPre() {
        const isCloneMode = this._ext._isCloneDrivenMode?.() ??
            (this._ext._getActiveMode() === 'desktop' || this._ext._isOverviewWorkspaceCloneActive());
        if (isCloneMode)
            this.disableAllPanelSubtrees();
        else
            this.restoreAllPanelSubtrees();
    }

    /**
     * Disables pointer reactivity across all managed panel subtrees.
     */
    disableAllPanelSubtrees() {
        for (const [panelActor] of this._ext._managedPanels)
            disableSubtreeReactivity(panelActor, this._disabledSubtreeNodes);
    }

    /**
     * Restores pointer reactivity across all previously disabled panel subtrees.
     */
    restoreAllPanelSubtrees() {
        restoreSubtreeReactivity(this._disabledSubtreeNodes);
    }

    /**
     * Clears the `hover` state on the currently hovered real panel button.
     */
    clearHoveredButton() {
        if (this._hoveredButton) {
            try {
                this._hoveredButton.hover = false;
            } catch {
                // Ignore destroyed actor
            }
            this._hoveredButton = null;
        }
    }

    /**
     * Returns true if `node` is an interactive panel button or originally-reactive widget.
     */
    _isPanelButtonActor(node) {
        if (!node)
            return false;

        if (node === Main.panel?.statusArea?.activities)
            return true;

        if (node.menu || node._delegate?.menu)
            return true;

        if (node instanceof St.Button)
            return true;

        const style = (node.style_class || '').toLowerCase();
        return style.includes('panel-button');
    }

    /**
     * Finds the deepest visible panel button actor at stage coordinates `(stageX, stageY)`.
     */
    _findRealPanelTargetAt(panelActor, stageX, stageY) {
        let bestButton = null;

        const walk = (node, depth) => {
            if (!node.visible)
                return;

            const [nx, ny] = node.get_transformed_position();
            const [nw, nh] = node.get_transformed_size();
            if (stageX < nx || stageX >= nx + nw || stageY < ny || stageY >= ny + nh)
                return;

            if (depth >= 1 && this._isPanelButtonActor(node))
                bestButton = node;

            for (const child of node.get_children?.() ?? [])
                walk(child, depth + 1);
        };

        walk(panelActor, 0);
        return bestButton;
    }

    /**
     * Keeps `target.reactive = true` while its popup menu is open, then restores `false` on close.
     */
    _ensureTargetReactiveWhileMenuOpen(target, menu) {
        if (!target || !menu || typeof menu.connectObject !== 'function')
            return;

        target.reactive = true;
        menu.connectObject(
            'open-state-changed', (_m, isOpen) => {
                if (!isOpen) {
                    try { menu.disconnectObject(this); } catch {}
                    if (this._ext._isCloneDrivenMode?.() ?? this._ext._getActiveMode() === 'desktop') {
                        target.reactive = false;
                        this._disabledSubtreeNodes.add(target);
                    }
                }
            },
            this
        );
    }

    /**
     * Activates `target` via Activities toggle, `PopupMenu` toggle, button vfunc, or click gesture.
     */
    _activatePanelButton(target, event) {
        if (!target)
            return false;

        if (target === Main.panel?.statusArea?.activities) {
            if (!this._overviewToggleIdleId) {
                this._overviewToggleIdleId = GLib.idle_add(GLib.PRIORITY_DEFAULT, () => {
                    this._overviewToggleIdleId = 0;
                    Main.overview.toggle();
                    return GLib.SOURCE_REMOVE;
                });
            }
            return true;
        }

        const menu = target.menu ?? target._delegate?.menu;
        if (menu && typeof menu.toggle === 'function') {
            this._ensureTargetReactiveWhileMenuOpen(target, menu);
            menu.toggle(event);
            return true;
        }

        const wasReactive = target.reactive;
        target.reactive = true;
        try {
            if (typeof target.vfunc_button_press_event === 'function')
                target.vfunc_button_press_event(event);
            target.emit('button-press-event', event);

            if (typeof target.vfunc_button_release_event === 'function')
                target.vfunc_button_release_event(event);
            target.emit('button-release-event', event);

            if (typeof target.vfunc_clicked === 'function')
                target.vfunc_clicked();
            else if (target instanceof St.Button)
                target.emit('clicked', event.get_button?.() ?? 1);

            const postMenu = target.menu ?? target._delegate?.menu;
            if (postMenu?.isOpen) {
                this._ensureTargetReactiveWhileMenuOpen(target, postMenu);
                return true;
            }
        } finally {
            if (!wasReactive && !(target.menu ?? target._delegate?.menu)?.isOpen) {
                target.reactive = false;
                this._disabledSubtreeNodes.add(target);
            }
        }
        return true;
    }

    /**
     * Forwards hover, click, touch, and scroll events from a panel clone to the underlying real button.
     */
    _onClonePointerEvent(panelActor, event) {
        const mode = this._ext._getActiveMode();
        if (mode !== 'desktop' && !this._ext._isOverviewUiGroupCloneActive?.())
            return Clutter.EVENT_PROPAGATE;

        const type = event.type();
        if (type === Clutter.EventType.LEAVE) {
            this.clearHoveredButton();
            return Clutter.EVENT_PROPAGATE;
        }

        const [px, py] = event.get_coords();
        const target = this._findRealPanelTargetAt(panelActor, px, py);

        if (type === Clutter.EventType.MOTION || type === Clutter.EventType.ENTER) {
            if (target !== this._hoveredButton) {
                this.clearHoveredButton();
                if (target) {
                    this._hoveredButton = target;
                    try {
                        target.hover = true;
                    } catch {
                        // Ignore non-hoverable actor
                    }
                }
            }
            if (target && type === Clutter.EventType.MOTION) {
                try { target.emit('motion-event', event); } catch {}
            }
            return target ? Clutter.EVENT_STOP : Clutter.EVENT_PROPAGATE;
        }

        if (!target)
            return Clutter.EVENT_PROPAGATE;

        const wasReactive = target.reactive;
        target.reactive = true;
        try {
            if (type === Clutter.EventType.BUTTON_PRESS) {
                const button = event.get_button();
                if (target === Main.panel?.statusArea?.activities &&
                    (button === Clutter.BUTTON_PRIMARY || button === Clutter.BUTTON_MIDDLE)) {
                    this._activatePanelButton(target, event);
                } else {
                    try { target.vfunc_button_press_event?.(event); } catch {}
                    try { target.emit('button-press-event', event); } catch {}
                }
                return Clutter.EVENT_STOP;
            }

            if (type === Clutter.EventType.BUTTON_RELEASE) {
                const button = event.get_button();
                if (target !== Main.panel?.statusArea?.activities) {
                    const menu = target.menu ?? target._delegate?.menu;
                    const wasMenuOpen = Boolean(menu?.isOpen);
                    try { target.vfunc_button_release_event?.(event); } catch {}
                    try { target.emit('button-release-event', event); } catch {}

                    const isMenuOpenNow = Boolean(menu?.isOpen || Main.panel?.menuManager?.activeMenu);
                    if (!wasMenuOpen && !isMenuOpenNow &&
                        (button === Clutter.BUTTON_PRIMARY || button === Clutter.BUTTON_MIDDLE)) {
                        if (menu && typeof menu.toggle === 'function')
                            menu.toggle(event);
                        else if (typeof target.vfunc_clicked === 'function')
                            target.vfunc_clicked();
                        else if (target instanceof St.Button)
                            target.emit('clicked', button);
                    }
                }
                return Clutter.EVENT_STOP;
            }
        } finally {
            const activeMenu = (target.menu ?? target._delegate?.menu)?.isOpen
                ? (target.menu ?? target._delegate?.menu)
                : Main.panel?.menuManager?.activeMenu;
            if (activeMenu) {
                this._ensureTargetReactiveWhileMenuOpen(target, activeMenu);
            } else if (!wasReactive) {
                target.reactive = false;
                this._disabledSubtreeNodes.add(target);
            }
        }

        if (type === Clutter.EventType.TOUCH_BEGIN) {
            this._activatePanelButton(target, event);
            return Clutter.EVENT_STOP;
        }

        if (type === Clutter.EventType.TOUCH_END) {
            try { target.vfunc_touch_event?.(event); } catch {}
            target.emit('touch-event', event);
            return Clutter.EVENT_STOP;
        }

        if (type === Clutter.EventType.SCROLL) {
            try { target.vfunc_scroll_event?.(event); } catch {}
            target.emit('scroll-event', event);
            return Clutter.EVENT_STOP;
        }

        return Clutter.EVENT_PROPAGATE;
    }

    /**
     * Connects pointer, touch, and scroll event listeners to `clone`.
     */
    _connectClonePointerEvents(clone, actor) {
        clone.connectObject(
            'motion-event', (_c, ev) => this._onClonePointerEvent(actor, ev),
            'enter-event', (_c, ev) => this._onClonePointerEvent(actor, ev),
            'leave-event', (_c, ev) => this._onClonePointerEvent(actor, ev),
            'button-press-event', (_c, ev) => this._onClonePointerEvent(actor, ev),
            'button-release-event', (_c, ev) => this._onClonePointerEvent(actor, ev),
            'touch-event', (_c, ev) => this._onClonePointerEvent(actor, ev),
            'scroll-event', (_c, ev) => this._onClonePointerEvent(actor, ev),
            this
        );
    }

    /**
     * Synchronizes position and size for all active desktop panel clones.
     */
    _syncAllDesktopClonesGeometry() {
        for (const [actor, clone] of this._desktopClones)
            syncCloneGeometry(actor, clone);
    }

    /**
     * Returns the persistent reactive `Clutter.Clone` for `actor`, creating and binding it if needed.
     */
    ensureDesktopClone(actor) {
        let clone = this._desktopClones.get(actor);
        if (clone)
            return clone;

        clone = new Clutter.Clone({
            source: actor,
            reactive: true,
        });
        this._desktopClones.set(actor, clone);

        const syncGeometry = () => syncCloneGeometry(actor, clone);

        actor.connectObject(
            'notify::x', syncGeometry,
            'notify::y', syncGeometry,
            'notify::translation-x', syncGeometry,
            'notify::translation-y', syncGeometry,
            'notify::width', syncGeometry,
            'notify::height', syncGeometry,
            'notify::visible', syncGeometry,
            this
        );

        if (!this._panelBoxConnected && Main.layoutManager.panelBox) {
            this._panelBoxConnected = true;
            Main.layoutManager.panelBox.connectObject(
                'notify::allocation', () => this._syncAllDesktopClonesGeometry(),
                'notify::translation-y', () => this._syncAllDesktopClonesGeometry(),
                this
            );
        }

        this._connectClonePointerEvents(clone, actor);
        syncGeometry();
        return clone;
    }

    /**
     * Disconnects and destroys all persistent desktop panel clones.
     */
    clearDesktopClones() {
        this.clearHoveredButton();
        if (this._panelBoxConnected) {
            this._panelBoxConnected = false;
            try {
                Main.layoutManager.panelBox?.disconnectObject(this);
            } catch {
                // Ignore destroyed panelBox
            }
        }
        for (const [actor, clone] of this._desktopClones) {
            try {
                actor.disconnectObject(this);
            } catch {
                // Ignore destroyed actor
            }
            try {
                clone.disconnectObject(this);
                clone.destroy();
            } catch {
                // Ignore destroyed clone
            }
        }
        this._desktopClones.clear();
    }

    /**
     * Stacks managed panels or clones above the wallpaper/desktop icons and below normal windows.
     */
    enforceStackOrder() {
        if (this._ext._getActiveMode() !== 'desktop')
            return;

        const windowGroup = getWindowGroup();
        if (!windowGroup)
            return;

        const bgGroup = Main.layoutManager._backgroundGroup;
        const cloneSet = new Set();

        for (const [actor] of this._ext._managedPanels) {
            const clone = this.ensureDesktopClone(actor);
            cloneSet.add(clone);
            reparentActor(clone, windowGroup);
            syncCloneGeometry(actor, clone);
        }

        let anchor = bgGroup?.get_parent() === windowGroup ? bgGroup : null;

        for (const child of windowGroup.get_children()) {
            if (cloneSet.has(child))
                continue;

            const isDesktop = child instanceof Meta.WindowActor &&
                this._ext._isDesktopWindow(child.get_meta_window());

            if (child === bgGroup || isDesktop)
                anchor = child;
        }

        for (const [actor] of this._ext._managedPanels) {
            const clone = this._desktopClones.get(actor);
            if (!clone || clone.get_parent() !== windowGroup)
                continue;

            if (anchor) {
                if (clone.get_previous_sibling() !== anchor)
                    windowGroup.set_child_above_sibling(clone, anchor);
            } else if (windowGroup.get_first_child() !== clone) {
                windowGroup.set_child_below_sibling(clone, null);
            }

            anchor = clone;
        }
    }

    /**
     * Disconnects all signals, destroys temporary actors, and cleans up state for this handler.
     */
    destroy() {
        if (this._overviewToggleIdleId) {
            GLib.source_remove(this._overviewToggleIdleId);
            this._overviewToggleIdleId = 0;
        }
        this.clearHoveredButton();
        this.restoreAllPanelSubtrees();
        this.clearDesktopClones();
    }
}
