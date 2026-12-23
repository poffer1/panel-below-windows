import Clutter from 'gi://Clutter';
import Cogl from 'gi://Cogl';
import GObject from 'gi://GObject';
import Shell from 'gi://Shell';
import St from 'gi://St';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as Util from 'resource:///org/gnome/shell/misc/util.js';
import { Workspace } from 'resource:///org/gnome/shell/ui/workspace.js';
import * as WorkspacesView from 'resource:///org/gnome/shell/ui/workspacesView.js';
import { OverviewBaseHandler, safe } from './desktop-helper.js';

const BACKGROUND_CORNER_RADIUS_PX = 30;
const ROUNDED_CLIP_DECLARATIONS = `
uniform vec2 u_size;
uniform float u_radius;
float roundedRectAlpha(vec2 pos, vec2 size, float radius) {
    if (radius <= 0.0) return 1.0;
    float r = min(radius, min(size.x, size.y) * 0.5);
    vec2 halfSize = size * 0.5;
    vec2 p = abs(pos - halfSize) - (halfSize - vec2(r));
    return 1.0 - smoothstep(-0.5, 0.5, length(max(p, 0.0)) + min(max(p.x, p.y), 0.0) - r);
}`;
const ROUNDED_CLIP_CODE = `
cogl_color_out *= roundedRectAlpha(cogl_tex_coord0_in.xy * u_size, u_size, u_radius);`;

const RoundedClipEffect = GObject.registerClass({
    GTypeName: 'PanelBelowWindowsRoundedClipEffect',
}, class RoundedClipEffect extends Shell.GLSLEffect {
    _init() {
        super._init();
        this._radius = this._width = this._height = 0;
        this._sizeLocation = this.get_uniform_location('u_size');
        this._radiusLocation = this.get_uniform_location('u_radius');
    }

    /** Injects the rounded-rectangle alpha-clipping GLSL fragment snippet into the Cogl pipeline. */
    vfunc_build_pipeline() {
        this.add_glsl_snippet(Cogl.SnippetHook.FRAGMENT, ROUNDED_CLIP_DECLARATIONS, ROUNDED_CLIP_CODE, false);
    }

    /** Updates shader uniforms (`u_size`, `u_radius`) and queues a repaint when geometry or radius changes. */
    setParams(width, height, radius) {
        if (this._width === width && this._height === height && this._radius === radius) return;
        this._width = width;
        this._height = height;
        this._radius = radius;
        if (this._sizeLocation >= 0) this.set_uniform_float(this._sizeLocation, 2, [width, height]);
        if (this._radiusLocation >= 0) this.set_uniform_float(this._radiusLocation, 1, [radius]);
        this.queue_repaint();
    }
});

/** Overview Mode (`workspace-clone`): renders GLSL-rounded-clipped panel clones inside each workspace preview. */
export class OverviewWorkspaceCloneHandler extends OverviewBaseHandler {
    constructor(ext) {
        super(ext);
        this._overviewWorkspaces = new Map();
        this._scrollAdjustments = new Set();
    }

    /** Hooks `Workspace._init`, `WorkspacesView._init`, and `Main.overview` signals. */
    init(injectionManager) {
        const handler = this;
        injectionManager.overrideMethod(Workspace.prototype, '_init', original => function (...args) {
            const res = original.apply(this, args);
            handler.registerOverviewWorkspace(this);
            return res;
        });

        injectionManager.overrideMethod(WorkspacesView.WorkspacesView.prototype, '_init', original => function (...args) {
            const res = original.apply(this, args);
            const adj = this._scrollAdjustment;
            if (adj) {
                handler._scrollAdjustments.add(adj);
                adj.connectObject('notify::value', () => this._updateWorkspacesState(), handler);
                this.connectObject('destroy', () => handler._scrollAdjustments.delete(adj), handler);
            }
            return res;
        });

        Main.overview.connectObject(
            'showing', () => { this.setPendingFocusWindow(null); this._ext._applyMode('overview'); },
            'hidden', () => {
                const pending = this._pendingFocusWindow;
                this.setPendingFocusWindow(null);
                if (pending) this._activateIfUnfocused(pending);
                this.clearAllOverviewWorkspaceClones(false);
                if (!this._ext._isSwitchingWorkspace) this._ext._restorePanelOpacity();
                this._ext._syncManagedPanels();
                this._ext._applyMode('desktop');
            },
            this
        );
        Main.overview._overview?._controls?._stateAdjustment?.connectObject('notify::value', () => this.refreshAllOverviewWorkspaceClones(), this);
    }

    /** Returns true while Overview is visible in `'workspace-clone'` mode. */
    isWorkspaceCloneActive() { return Main.overview.visible; }
    /** Re-applies the active mode when `overview-mode` changes in GSettings. */
    onOverviewModeChanged() { if (!this._ext._isSwitchingWorkspace) this._ext._applyMode(this._ext._getActiveMode()); }
    /** No-op (`workspace-clone` places panel clones inside workspaces rather than offsetting chrome). */
    onOverviewPaddingChanged() {}
    /** Re-syncs scaled panel clones across all Overview workspaces on monitor changes. */
    onMonitorsChanged() { this.refreshAllOverviewWorkspaceClones(); }
    /** Re-syncs scaled panel clones when panel dimensions change while Overview is open. */
    onPanelAllocationChanged() { if (this.isWorkspaceCloneActive()) this.refreshAllOverviewWorkspaceClones(); }

    /** Hides real panels (`opacity = 0`), enforces Desktop stack order, and refreshes workspace clones. */
    apply() {
        this._ext._desktopHandler?.onLeave?.();
        this._ext._syncManagedPanels();
        this._ext._desktopHandler?.enforceStackOrder?.();
        this.refreshAllOverviewWorkspaceClones();
        this._ext._setPanelOpacity(0);
    }

    /** Interpolates workspace background corner radius (`0–30 px`) from Overview state adjustment. */
    _getOverviewCornerRadius(ws) {
        const bg = ws?._background;
        if (!bg) return 0;
        const adj = ws._overviewAdjustment ?? bg._overviewAdjustment ?? Main.overview._overview?._controls?._stateAdjustment;
        const progress = 1 - Math.abs(1 - Math.clamp(adj?.value ?? (Main.overview.visible ? 1 : 0), 0, 2));
        return Util.lerp(0, BACKGROUND_CORNER_RADIUS_PX, progress);
    }

    /** Attaches a GLSL-rounded-clipped clone container above `ws._background`. */
    registerOverviewWorkspace(ws) {
        if (!ws?._background || this._overviewWorkspaces.has(ws)) return;
        const clipEffect = new RoundedClipEffect();
        const container = new St.Widget({ reactive: false, clip_to_allocation: true, visible: true });
        container.add_effect(clipEffect);
        for (const coordinate of [Clutter.BindCoordinate.POSITION, Clutter.BindCoordinate.SIZE])
            container.add_constraint(new Clutter.BindConstraint({ source: ws._background, coordinate }));

        ws.add_child(container);
        ws.set_child_above_sibling(container, ws._background);
        this._overviewWorkspaces.set(ws, { container, clipEffect, clones: [] });

        ws._background.connectObject(
            'notify::allocation', () => this._syncOverviewWorkspaceClones(ws),
            'notify::scale-x', () => this._syncContainerTransform(ws),
            'notify::scale-y', () => this._syncContainerTransform(ws),
            'notify::translation-x', () => this._syncContainerTransform(ws),
            'notify::translation-y', () => this._syncContainerTransform(ws),
            'notify::pivot-point', () => this._syncContainerTransform(ws),
            this
        );
        ws._background._overviewAdjustment?.connectObject('notify::value', () => this._syncOverviewWorkspaceClones(ws), this);
        ws.connectObject('destroy', () => this._overviewWorkspaces.delete(ws), this);

        this._syncOverviewWorkspaceClones(ws);
        this._syncContainerTransform(ws);
    }

    /** Mirrors `ws._background` scale, translation, and pivot point onto the clone container. */
    _syncContainerTransform(ws) {
        const entry = this._overviewWorkspaces.get(ws);
        const bg = ws?._background;
        if (!entry || !bg) return;
        const [pivotX, pivotY] = bg.get_pivot_point();
        entry.container.set_pivot_point(pivotX, pivotY);
        entry.container.set_scale(bg.scale_x, bg.scale_y);
        entry.container.set_translation(bg.translation_x, bg.translation_y, bg.translation_z);
    }

    /** Updates panel clone geometry, scale, and rounded corner radius for `ws`. */
    _syncOverviewWorkspaceClones(ws) {
        const entry = this._overviewWorkspaces.get(ws);
        const bg = ws?._background;
        if (!entry || bg?.get_parent() !== ws) return;

        const monitorIndex = ws.monitorIndex ?? ws._monitorIndex;
        const monitor = Main.layoutManager.monitors?.[monitorIndex];
        if (!monitor || monitor.width <= 0 || monitor.height <= 0) return;

        entry.container.visible = true;
        if (entry.container.get_previous_sibling() !== bg) ws.set_child_above_sibling(entry.container, bg);

        const bgBox = bg.get_allocation_box();
        const [bgWidth, bgHeight] = [bgBox.get_width(), bgBox.get_height()];
        if (bgWidth <= 0 || bgHeight <= 0) return;

        entry.clipEffect.setParams(bgWidth, bgHeight, this._getOverviewCornerRadius(ws));
        const [scaleX, scaleY] = [bgWidth / monitor.width, bgHeight / monitor.height];

        const desiredPanels = [...this._ext._managedPanels.keys()].filter(actor => {
            if (!actor.visible) return false;
            const actorMonitor = Main.layoutManager.findMonitorForActor(actor);
            return !actorMonitor || actorMonitor.index === monitorIndex;
        });

        if (entry.clones.length !== desiredPanels.length || entry.clones.some((c, i) => c.source !== desiredPanels[i])) {
            for (const clone of entry.clones) safe(() => clone.destroy());
            entry.clones = desiredPanels.map(source => {
                const clone = new Clutter.Clone({ source, reactive: false });
                entry.container.add_child(clone);
                return clone;
            });
        }

        for (const clone of entry.clones) {
            const src = clone.source;
            if (!src) continue;
            const [sx, sy] = src.get_transformed_position();
            const [srcW, srcH] = [src.width > 0 ? src.width : monitor.width, src.height > 0 ? src.height : 0];
            if (srcW > 0 && srcH > 0) clone.set_size(srcW, srcH);
            clone.set_position(((Number.isFinite(sx) ? sx : src.x) - monitor.x) * scaleX, ((Number.isFinite(sy) ? sy : src.y) - monitor.y) * scaleY);
            clone.set_scale(scaleX, scaleY);
        }
        this._syncContainerTransform(ws);
    }

    /** Refreshes panel clones across all registered Overview workspaces. */
    refreshAllOverviewWorkspaceClones() {
        for (const ws of this._overviewWorkspaces.keys()) this._syncOverviewWorkspaceClones(ws);
    }

    /** Destroys workspace panel clones and optionally disconnects workspace signal listeners. */
    clearAllOverviewWorkspaceClones(disconnectWorkspaces = false) {
        for (const [ws, entry] of this._overviewWorkspaces) {
            for (const clone of entry.clones) safe(() => clone.destroy());
            entry.clones = [];
            entry.container.visible = false;
            if (disconnectWorkspaces) {
                safe(() => {
                    entry.container?.destroy();
                    ws._background?.disconnectObject(this);
                    ws._background?._overviewAdjustment?.disconnectObject(this);
                    ws.disconnectObject(this);
                });
            }
        }
        if (disconnectWorkspaces) this._overviewWorkspaces.clear();
    }

    /** Clears focus tracking, workspace clones, scroll adjustment listeners, and Overview signals. */
    destroy() {
        this._destroyFocusTracking();
        this.clearAllOverviewWorkspaceClones(true);
        for (const adj of this._scrollAdjustments) safe(() => adj.disconnectObject(this));
        this._scrollAdjustments.clear();
        for (const obj of [Main.overview, Main.overview._overview?._controls?._stateAdjustment])
            safe(() => obj?.disconnectObject(this));
    }
}
