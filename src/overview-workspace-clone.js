import Clutter from 'gi://Clutter';
import Cogl from 'gi://Cogl';
import GObject from 'gi://GObject';
import Meta from 'gi://Meta';
import Shell from 'gi://Shell';
import St from 'gi://St';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as Util from 'resource:///org/gnome/shell/misc/util.js';
import { Workspace } from 'resource:///org/gnome/shell/ui/workspace.js';
import * as WorkspacesView from 'resource:///org/gnome/shell/ui/workspacesView.js';

const BACKGROUND_CORNER_RADIUS_PX = 30;

const ROUNDED_CLIP_DECLARATIONS = `
uniform vec2 u_size;
uniform float u_radius;

float roundedRectAlpha(vec2 pos, vec2 size, float radius) {
    if (radius <= 0.0)
        return 1.0;
    float r = min(radius, min(size.x, size.y) * 0.5);
    vec2 halfSize = size * 0.5;
    vec2 p = abs(pos - halfSize) - (halfSize - vec2(r));
    float dist = length(max(p, 0.0)) + min(max(p.x, p.y), 0.0) - r;
    return 1.0 - smoothstep(-0.5, 0.5, dist);
}
`;

const ROUNDED_CLIP_CODE = `
vec2 pixelPos = cogl_tex_coord0_in.xy * u_size;
float cornerAlpha = roundedRectAlpha(pixelPos, u_size, u_radius);
cogl_color_out *= cornerAlpha;
`;

/**
 * Fragment-shader rounded-rectangle clip effect matching GNOME Shell's
 * `WorkspaceBackground` corner radius during Overview transitions.
 */
const RoundedClipEffect = GObject.registerClass({
    GTypeName: 'PanelBelowWindowsRoundedClipEffect',
}, class RoundedClipEffect extends Shell.GLSLEffect {
    _init() {
        super._init();
        this._radius = 0;
        this._width = 0;
        this._height = 0;
        this._sizeLocation = this.get_uniform_location('u_size');
        this._radiusLocation = this.get_uniform_location('u_radius');
    }

    /**
     * Injects the rounded-rectangle alpha-clipping GLSL fragment snippet into the Cogl pipeline.
     */
    vfunc_build_pipeline() {
        this.add_glsl_snippet(
            Cogl.SnippetHook.FRAGMENT,
            ROUNDED_CLIP_DECLARATIONS,
            ROUNDED_CLIP_CODE,
            false
        );
    }

    /**
     * Updates shader uniforms (`u_size`, `u_radius`) and queues a repaint when geometry or radius changes.
     */
    setParams(width, height, radius) {
        if (this._width === width && this._height === height && this._radius === radius)
            return;

        this._width = width;
        this._height = height;
        this._radius = radius;

        if (this._sizeLocation >= 0)
            this.set_uniform_float(this._sizeLocation, 2, [width, height]);
        if (this._radiusLocation >= 0)
            this.set_uniform_float(this._radiusLocation, 1, [radius]);

        this.queue_repaint();
    }
});

/**
 * Overview Mode handler for `'workspace-clone'` ("Panel in workspace").
 *
 * Hides the real panels (`opacity = 0`) and renders scaled, GLSL-rounded-clipped
 * `Clutter.Clone` copies inside each workspace preview above `ws._background`
 * and below `WindowPreview` actors.
 */
export class OverviewWorkspaceCloneHandler {
    constructor(ext) {
        this._ext = ext;
        this._pendingFocusWindow = null;
        this._pendingWindowActors = new Set();
        this._overviewWorkspaces = new Map();
        this._scrollAdjustments = new Set();
    }

    /**
     * Registers GNOME Shell signal listeners and `InjectionManager` method overrides for this mode.
     */
    init(injectionManager) {
        const handler = this;

        injectionManager.overrideMethod(
            Workspace.prototype,
            '_init',
            original => function (...args) {
                const result = original.apply(this, args);
                handler.registerOverviewWorkspace(this);
                return result;
            }
        );

        injectionManager.overrideMethod(
            WorkspacesView.WorkspacesView.prototype,
            '_init',
            original => function (...args) {
                const result = original.apply(this, args);
                if (this._scrollAdjustment) {
                    const adj = this._scrollAdjustment;
                    handler._scrollAdjustments.add(adj);
                    adj.connectObject(
                        'notify::value',
                        () => this._updateWorkspacesState(),
                        handler
                    );
                    this.connectObject(
                        'destroy',
                        () => handler._scrollAdjustments.delete(adj),
                        handler
                    );
                }
                return result;
            }
        );

        Main.overview.connectObject(
            'showing', () => {
                this.setPendingFocusWindow(null);
                this._ext._applyMode('overview');
            },
            'hidden', () => {
                const pending = this._pendingFocusWindow;
                this.setPendingFocusWindow(null);
                if (pending)
                    this._activateIfUnfocused(pending);

                this.clearAllOverviewWorkspaceClones(false);
                if (!this._ext._isSwitchingWorkspace)
                    this._ext._restorePanelOpacity();
                this._ext._syncManagedPanels();
                this._ext._applyMode('desktop');
            },
            this
        );

        Main.overview._overview?._controls?._stateAdjustment?.connectObject(
            'notify::value', () => this.refreshAllOverviewWorkspaceClones(),
            this
        );
    }

    /**
     * Returns true when Overview is visible in `workspace-clone` mode.
     */
    isWorkspaceCloneActive() {
        return Main.overview.visible;
    }

    /**
     * Re-applies layout and opacity rules after `overview-mode` changes in GSettings.
     */
    onOverviewModeChanged() {
        if (!this._ext._isSwitchingWorkspace)
            this._ext._applyMode(this._ext._getActiveMode());
    }

    /**
     * Updates Overview top padding when `overview-ui-group-padding` is toggled.
     */
    onOverviewPaddingChanged() {}

    /**
     * Rebuilds or resizes mode-specific actors when monitor configuration changes.
     */
    onMonitorsChanged() {
        this.refreshAllOverviewWorkspaceClones();
    }

    /**
     * Updates padding or clone transforms when panel dimensions change.
     */
    onPanelAllocationChanged() {
        if (this.isWorkspaceCloneActive())
            this.refreshAllOverviewWorkspaceClones();
    }

    /**
     * Applies this mode’s scene-graph stacking, visibility, and layout rules.
     */
    apply() {
        this._ext._desktopHandler?.onLeave?.();
        this._ext._syncManagedPanels();
        this._ext._desktopHandler?.enforceStackOrder?.();
        this.refreshAllOverviewWorkspaceClones();
        this._ext._setPanelOpacity(0);
    }

    /**
     * Interpolates the workspace background corner radius (0–30 px) from Overview state adjustment.
     */
    _getOverviewCornerRadius(ws) {
        const bg = ws?._background;
        if (!bg)
            return 0;

        const adj =
            ws._overviewAdjustment ??
            bg._overviewAdjustment ??
            Main.overview._overview?._controls?._stateAdjustment;

        const rawProgress = adj?.value ?? (Main.overview.visible ? 1 : 0);
        const clamped = Math.clamp(rawProgress, 0, 2);
        const progress = 1 - Math.abs(1 - clamped);

        return Util.lerp(0, BACKGROUND_CORNER_RADIUS_PX, progress);
    }

    /**
     * Attaches a GLSL-rounded-clipped panel clone container above `ws._background`.
     */
    registerOverviewWorkspace(ws) {
        if (!ws || !ws._background || this._overviewWorkspaces.has(ws))
            return;

        const clipEffect = new RoundedClipEffect();
        const container = new St.Widget({
            reactive: false,
            clip_to_allocation: true,
            visible: true,
        });
        container.add_effect(clipEffect);

        container.add_constraint(new Clutter.BindConstraint({
            source: ws._background,
            coordinate: Clutter.BindCoordinate.POSITION,
        }));
        container.add_constraint(new Clutter.BindConstraint({
            source: ws._background,
            coordinate: Clutter.BindCoordinate.SIZE,
        }));

        ws.add_child(container);
        ws.set_child_above_sibling(container, ws._background);

        this._overviewWorkspaces.set(ws, {
            container,
            clipEffect,
            clones: [],
            lastRadius: -1,
        });

        ws._background.connectObject(
            'notify::allocation', () => this._syncOverviewWorkspaceClones(ws),
            'notify::scale-x', () => this._syncContainerTransform(ws),
            'notify::scale-y', () => this._syncContainerTransform(ws),
            'notify::translation-x', () => this._syncContainerTransform(ws),
            'notify::translation-y', () => this._syncContainerTransform(ws),
            'notify::pivot-point', () => this._syncContainerTransform(ws),
            this
        );

        ws._background._overviewAdjustment?.connectObject(
            'notify::value', () => this._syncOverviewWorkspaceClones(ws),
            this
        );

        ws.connectObject('destroy', () => this._overviewWorkspaces.delete(ws), this);

        this._syncOverviewWorkspaceClones(ws);
        this._syncContainerTransform(ws);
    }

    /**
     * Mirrors `ws._background` scale, translation, and pivot point onto the clone container.
     */
    _syncContainerTransform(ws) {
        const entry = this._overviewWorkspaces.get(ws);
        const bg = ws?._background;
        if (!entry || !bg)
            return;

        const [pivotX, pivotY] = bg.get_pivot_point();
        entry.container.set_pivot_point(pivotX, pivotY);
        entry.container.set_scale(bg.scale_x, bg.scale_y);
        entry.container.set_translation(bg.translation_x, bg.translation_y, bg.translation_z);
    }

    /**
     * Updates panel clone positions, scales, and rounded clip radius for `ws`.
     */
    _syncOverviewWorkspaceClones(ws) {
        const entry = this._overviewWorkspaces.get(ws);
        const bg = ws?._background;
        if (!entry || !bg || bg.get_parent() !== ws)
            return;

        const monitorIndex = ws.monitorIndex ?? ws._monitorIndex;
        const monitor = Main.layoutManager.monitors?.[monitorIndex];
        if (!monitor || monitor.width <= 0 || monitor.height <= 0)
            return;

        entry.container.visible = true;
        if (entry.container.get_previous_sibling() !== bg)
            ws.set_child_above_sibling(entry.container, bg);

        const bgBox = bg.get_allocation_box();
        const bgWidth = bgBox.get_width();
        const bgHeight = bgBox.get_height();
        if (bgWidth <= 0 || bgHeight <= 0)
            return;

        const radius = this._getOverviewCornerRadius(ws);
        entry.lastRadius = radius;
        entry.clipEffect.setParams(bgWidth, bgHeight, radius);

        const scaleX = bgWidth / monitor.width;
        const scaleY = bgHeight / monitor.height;

        const desiredPanels = [...this._ext._managedPanels.keys()].filter(actor => {
            if (!actor.visible)
                return false;
            const actorMonitor = Main.layoutManager.findMonitorForActor(actor);
            return !actorMonitor || actorMonitor.index === monitorIndex;
        });

        if (entry.clones.length !== desiredPanels.length ||
            entry.clones.some((c, idx) => c.source !== desiredPanels[idx])) {
            for (const clone of entry.clones) {
                try { clone.destroy(); } catch {}
            }
            entry.clones = [];

            for (const actor of desiredPanels) {
                const clone = new Clutter.Clone({ source: actor, reactive: false });
                entry.container.add_child(clone);
                entry.clones.push(clone);
            }
        }

        for (const clone of entry.clones) {
            const source = clone.source;
            if (!source)
                continue;
            const [sx, sy] = source.get_transformed_position();
            const srcX = Number.isFinite(sx) ? sx : source.x;
            const srcY = Number.isFinite(sy) ? sy : source.y;
            const srcW = source.width > 0 ? source.width : monitor.width;
            const srcH = source.height > 0 ? source.height : 0;
            if (srcW > 0 && srcH > 0)
                clone.set_size(srcW, srcH);
            clone.set_position((srcX - monitor.x) * scaleX, (srcY - monitor.y) * scaleY);
            clone.set_scale(scaleX, scaleY);
        }

        this._syncContainerTransform(ws);
    }

    /**
     * Refreshes panel clones across all registered Overview workspaces.
     */
    refreshAllOverviewWorkspaceClones() {
        for (const ws of this._overviewWorkspaces.keys())
            this._syncOverviewWorkspaceClones(ws);
    }

    /**
     * Destroys workspace panel clones and optionally disconnects workspace listeners.
     */
    clearAllOverviewWorkspaceClones(disconnectWorkspaces = false) {
        for (const [ws, entry] of this._overviewWorkspaces) {
            for (const clone of entry.clones) {
                try { clone.destroy(); } catch {}
            }
            entry.clones = [];
            entry.container.visible = false;

            if (disconnectWorkspaces) {
                try {
                    entry.container?.destroy();
                    ws._background?.disconnectObject(this);
                    ws._background?._overviewAdjustment?.disconnectObject(this);
                    ws.disconnectObject(this);
                } catch {}
            }
        }
        if (disconnectWorkspaces)
            this._overviewWorkspaces.clear();
    }

    /**
     * Handles newly created windows (stacking desktop windows or deferring focus until Overview closes).
     */
    onWindowCreated(metaWindow) {
        if (metaWindow.get_window_type() !== Meta.WindowType.NORMAL)
            return;

        if (Main.overview.visible)
            this.setPendingFocusWindow(metaWindow);

        const actor = metaWindow.get_compositor_private();
        if (actor) {
            this._pendingWindowActors.add(actor);
            actor.connectObject(
                'first-frame', () => {
                    this._pendingWindowActors.delete(actor);
                    try { actor.disconnectObject(this); } catch {}
                    if (Main.overview.visible)
                        this.setPendingFocusWindow(metaWindow);
                    else
                        this._activateIfUnfocused(metaWindow);
                },
                'destroy', () => {
                    this._pendingWindowActors.delete(actor);
                },
                this
            );
        }
    }

    /**
     * Tracks a window opened during Overview to activate once Overview finishes closing.
     */
    setPendingFocusWindow(metaWindow) {
        if (this._pendingFocusWindow) {
            try { this._pendingFocusWindow.disconnectObject(this); } catch {}
        }
        this._pendingFocusWindow = metaWindow;
        metaWindow?.connectObject('unmanaging', () => this.setPendingFocusWindow(null), this);
    }

    /**
     * Activates `metaWindow` if no normal window currently holds focus.
     */
    _activateIfUnfocused(metaWindow) {
        if (!metaWindow || metaWindow.has_focus())
            return;
        const focused = global.display.focus_window;
        if (!focused || this._ext._isDesktopWindow(focused) || metaWindow.demands_attention)
            Main.activateWindow(metaWindow);
    }

    /**
     * Disconnects all signals, destroys temporary actors, and cleans up state for this handler.
     */
    destroy() {
        for (const actor of this._pendingWindowActors) {
            try { actor.disconnectObject(this); } catch {}
        }
        this._pendingWindowActors.clear();
        this.setPendingFocusWindow(null);
        this.clearAllOverviewWorkspaceClones(true);
        for (const adj of this._scrollAdjustments) {
            try { adj.disconnectObject(this); } catch {}
        }
        this._scrollAdjustments.clear();
        for (const obj of [
            Main.overview,
            Main.overview._overview?._controls?._stateAdjustment,
        ]) {
            try { obj?.disconnectObject(this); } catch {}
        }
    }
}
