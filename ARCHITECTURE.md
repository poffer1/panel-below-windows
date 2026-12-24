# How It Works: Extension Behavior & Implementation

## What the Extension Does

By default, GNOME Shell pins the top panel above every application window and reserves a top strut so maximized windows stop at the panel's bottom edge. **Panel Below Windows** changes this behavior across every shell state:


- **On the Desktop:** Application windows overlap the top panel (including when maximized), while the panel stays visible above the desktop wallpaper and desktop icons (such as DING).
- **Click-Through Empty Space:** Clicking a panel button (`Activities`, clock/calendar, quick settings, app indicators) works normally, while clicking empty transparent space on the panel passes straight through to the window underneath.
- **In Overview & Workspace Switches:** Depending on the chosen preset or mode, the top panel either stays fixed below zooming/sliding windows, moves inside each workspace preview, or rises cleanly on top during transitions.

Because GNOME Shell uses different Clutter scene-graph hierarchies across **Desktop**, **Activities Overview**, and **Workspace Switch** states, the extension delegates layout and stacking logic to dedicated mode handlers coordinated by `extension.js`.

---

## Clutter Scene-Graph Z-Order Across Modes

```text
  =========================================================================================================================
  1. COMPATIBILITY (ZERO-CLONE)
  =========================================================================================================================
   Z-ORDER           1. DESKTOP                                 2. OVERVIEW                           3. WORKSPACE SWITCH
   (Front)           (reparent)                                 (ui-group)                                (reparent)
      ▲     ┌─────────────────────────────┐      ┌───────────────────────────────────┐      ┌─────────────────────────────┐
      │     │ 🟦 uiGroup                  │      │ 🟦 uiGroup                        │      │ 🟦 uiGroup                  │
      │     │   • [Stock Panel Pos] ──────┼──╮   │   🟧 REAL TOP PANEL               │      │   🟧 REAL TOP PANEL         │
      │     ├─────────────────────────────┤  │   ├───────────────────────────────────┤      ├─────────────────────────────┤
      │     │   🟨 overviewGroup (hidden) │  │   │   🟨 overviewGroup                │      │   🟪 monitorGroup           │
      │     ├─────────────────────────────┤  │   │   ┌─────────────────────────────┐ │      │   ┌───────────────────────┐ │
      │     │   🟩 windowGroup            │  │   │   │   • overviewRoot            │ │      │   │   • WorkspaceGroup    │ │
      │     │   ┌───────────────────────┐ │  │   │   │     • Overview Controls     │ │      │   │     • WindowClone     │ │
      │     │   │   • App Windows       │ │  │   │   │     • Workspace             │ │      │   │     • Wallpaper (cln) │ │
      │     │   │   🟧 REAL PANEL ◀─────┼─┼──╯   │   │       • WindowPreview       │ │      │   └───────────────────────┘ │
      │     │   │   • _backgroundGroup  │ │      │   │       • Wallpaper           │ │      ├─────────────────────────────┤
      │     │   │     • Wallpaper / DING│ │      │   └─────────────────────────────┘ │      │   🟨 overviewGroup (hidden) │
      ▼     │   └───────────────────────┘ │      ├───────────────────────────────────┤      ├─────────────────────────────┤
   (Back)   └─────────────────────────────┘      │   🟩 windowGroup (hidden)         │      │   🟩 windowGroup (hidden)   │
                                                 └───────────────────────────────────┘      └─────────────────────────────┘

  =========================================================================================================================
  2. WORKSPACE-BOUND
  =========================================================================================================================
   Z-ORDER           1. DESKTOP                                 2. OVERVIEW                           3. WORKSPACE SWITCH
   (Front)           (reparent)                              (workspace-clone)                               (clone)
      ▲     ┌─────────────────────────────┐      ┌───────────────────────────────────┐      ┌─────────────────────────────┐
      │     │ 🟦 uiGroup                  │      │ 🟦 uiGroup                        │      │ 🟦 uiGroup                  │
      │     │   • [Stock Panel Pos] ──────┼──╮   │   🟧 REAL TOP PANEL ──────────────┼──╮   │   🟧 REAL TOP PANEL ────────┼──╮
      │     ├─────────────────────────────┤  │   │     (opacity = 0)                 │  │   │     (opacity = 0)           │  │
      │     │   🟨 overviewGroup (hidden) │  │   ├───────────────────────────────────┤  │   ├─────────────────────────────┤  │
      │     ├─────────────────────────────┤  │   │   🟨 overviewGroup                │  │   │   🟪 monitorGroup           │  │
      │     │   🟩 windowGroup            │  │   │   ┌─────────────────────────────┐ │  │   │   ┌───────────────────────┐ │  │
      │     │   ┌───────────────────────┐ │  │   │   │   • overviewRoot            │ │  │   │   │   • WorkspaceGroup    │ │  │
      │     │   │   • App Windows       │ │  │   │   │     • Overview Controls     │ │  │   │   │     • WindowClone     │ │  │
      │     │   │   🟧 REAL PANEL ◀─────┼─┼──╯   │   │     • Workspace             │ │  │   │   │     🟠 PANEL CLONE ◀──┼─┼──╯
      │     │   │   • _backgroundGroup  │ │      │   │       • WindowPreview       │ │  │   │   │     • Wallpaper (cln) │ │
      │     │   │     • Wallpaper / DING│ │      │   │       🟠 PANEL CLONE (GLSL)◀┼─┼──╯   │   └───────────────────────┘ │
      │     │   └───────────────────────┘ │      │   │       • Wallpaper           │ │      ├─────────────────────────────┤
      ▼     └─────────────────────────────┘      │   └─────────────────────────────┘ │      │   🟨 overviewGroup (hidden) │
   (Back)                                        ├───────────────────────────────────┤      ├─────────────────────────────┤
                                                 │   🟩 windowGroup (hidden)         │      │   🟩 windowGroup (hidden)   │
                                                 └───────────────────────────────────┘      └─────────────────────────────┘

  =========================================================================================================================
  3. STATIONARY BELOW WINDOWS (Default)
  =========================================================================================================================
   Z-ORDER           1. DESKTOP                                 2. OVERVIEW                           3. WORKSPACE SWITCH
   (Front)           (reparent)                          (ui-group-below-windows)                  (reparent-below-windows)
      ▲     ┌─────────────────────────────┐      ┌───────────────────────────────────┐      ┌─────────────────────────────┐
      │     │ 🟦 uiGroup                  │      │ 🟦 uiGroup                        │      │ 🟦 uiGroup                  │
      │     │   • [Stock Panel Pos] ──────┼──╮   │   🟧 REAL TOP PANEL (0↔1: 0) ─────┼──╮   │   • [Stock Panel Pos] ──────┼──╮
      │     ├─────────────────────────────┤  │   │     (States 1 & 2: restored top)  │  │   ├─────────────────────────────┤  │
      │     │   🟨 overviewGroup (hidden) │  │   ├───────────────────────────────────┤  │   │   🟪 monitorGroup           │  │
      │     ├─────────────────────────────┤  │   │   🟨 overviewGroup                │  │   │   ┌───────────────────────┐ │  │
      │     │   🟩 windowGroup            │  │   │   ┌─────────────────────────────┐ │  │   │   │   • WorkspaceGroup    │ │  │
      │     │   ┌───────────────────────┐ │  │   │   │   • overviewRoot            │ │  │   │   │     • WindowClone     │ │  │
      │     │   │   • App Windows       │ │  │   │   │     • Controls (0↔1: opac=1)│ │  │   │   └───────────────────────┘ │  │
      │     │   │   🟧 REAL PANEL ◀─────┼─┼──╯   │   │     • Workspace             │ │  │   ├─────────────────────────────┤  │
      │     │   │   • _backgroundGroup  │ │      │   │       • WindowPreview       │ │  │   │   🟧 REAL PANEL ◀───────────┼──╯
      │     │   │     • Wallpaper / DING│ │      │   │       • Wallpaper (0↔1: 0)  │ │  │   ├─────────────────────────────┤
      │     │   └───────────────────────┘ │      │   └─────────────────────────────┘ │  │   │   🟣 _wsBgLayer             │
      │     └─────────────────────────────┘      │   ┌─────────────────────────────┐ │  │   │   ┌───────────────────────┐ │
      │                                          │   │ 🟡 _bgLayer (0↔1 only)      │ │  │   │   │   • Wallpapers (cln)  │ │
      │                                          │   │   🟠 PANEL CLONE ◀──────────┼─┼──╯   │   └───────────────────────┘ │
      │                                          │   │   • Controls Clones         │ │      ├─────────────────────────────┤
      ▼                                          │   │   • Wallpaper Clone         │ │      │   🟨 overviewGroup (hidden) │
   (Back)                                        │   └─────────────────────────────┘ │      ├─────────────────────────────┤
                                                 ├───────────────────────────────────┤      │   🟩 windowGroup (hidden)   │
                                                 │   🟩 windowGroup (hidden)         │      └─────────────────────────────┘
                                                 └───────────────────────────────────┘

  Legend:
    Squares (Stock GNOME Layers):
      🟦 uiGroup (Top-level Shell UI)      🟪 monitorGroup (Dynamic Workspace Switch Container)
      🟨 overviewGroup (Overview Layer)    🟩 windowGroup (Compositor Windows)
      🟧 Real Top Panel (Stock Actor)

    Circles (Custom Extension Layers):
      🟣 _wsBgLayer / 🟡 _bgLayer (Custom Clone Layers — color-matched to Workspace Switch / Overview)
      🟠 Panel Clone (Custom Clone Actor — inside each WorkspaceGroup / Workspace in Workspace-Bound)
      •  Child item (indented under its parent container)

  Notes:
	0↔1: 0 indicates object set to opacity=0 during transition from desktop to overview (before appgrid)  
	opac=1 (1/255 alpha) keeps Mutter 48 painting offscreen textures for Clutter.Clone
               without showing the original controls above _bgLayer (visible=false skips layout)	

```

---

## How It Is Implemented

### 1. Removing Window Struts & Restricting Input to Panel Buttons (`extension.js` & `src/desktop-helper.js`)

To let windows occupy the full screen height while keeping panel buttons clickable:
- **Strut Removal:** Managed panels (`Main.layoutManager.panelBox` and any multi-monitor panel containers) are registered in `Main.layoutManager._trackedActors` with `affectsStruts = false`.
- **Button-Only Input Regions:** Rather than making the full panel bar reactive, `extension.js` disables input tracking on the outer panel containers (`panelBox`, `Main.panel`, `_leftBox`, `_centerBox`, `_rightBox`) and registers **only individual visible panel buttons** with `affectsInputRegion = true`. Empty panel space has no input region and passes pointer events through to windows behind it.

### 2. Desktop Layering (`src/desktop.js` & `src/desktop-clone-below.js`)

The extension provides two ways to place the panel between the wallpaper and windows on the desktop:
- **Direct Reparenting (`reparent`, default — `src/desktop.js`):** Moves the real `panelBox` out of `Main.layoutManager.uiGroup` into `windowGroup` (`global.compositor.get_window_group()`), stacked directly above `_backgroundGroup` and any `Meta.WindowType.DESKTOP` windows, and below normal windows. Because the real widgets stay active in place, third-party panel extensions (such as *Tasks in panel* or *Blur My Shell*) retain native hover, gesture, and popup behavior.
- **Persistent Reactive Clone (`clone-below`, optional toggle — `src/desktop-clone-below.js`):** Leaves the real `panelBox` inside `uiGroup` at `opacity = 0` (for extensions that expect `panelBox` to remain in `uiGroup`) and places an integer-snapped `Clutter.Clone` inside `windowGroup` that forwards hover, click, touch, and scroll events to the underlying panel buttons.

### 3. Overview Transitions (`src/overview-*.js`)

When Overview opens, `overviewGroup` renders above `windowGroup` in `uiGroup`. Each Overview mode handles this stacking differently:

- **Panel on Top (`ui-group` — `src/overview-ui-group.js`):** Moves the real panel back into `uiGroup` above `overviewGroup` with zero clones, optionally adding top margin to Overview's search entry (`_searchEntryBin` via `updateOverviewPadding()`) so the panel does not cover it.
- **Panel in Workspace (`workspace-clone` — `src/overview-workspace-clone.js`):** Keeps the real panel hidden (`opacity = 0`) and renders a scaled `Clutter.Clone` inside each workspace preview above `ws._background` and below `WindowPreview` actors, using a custom `Shell.GLSLEffect` fragment shader (`RoundedClipEffect`) to match the workspace's animated 30px rounded corners.
- **Panel Stationary Below Windows (`ui-group-below-windows` — `src/overview-panel-below-windows.js`):**
  - **During `0 ↔ 1` Zoom (`stateAdjustment.value < 0.99`):** Inserts a sibling layer (`_bgLayer`) into `overviewGroup` directly below `overviewRoot` (`ControlsManager`). Inside `_bgLayer`, clones of Overview's UI controls (`searchBin`, `dash`, `thumbnailsBox`) sit at the bottom, pre-allocated workspace wallpaper clones (`_bgClones`) sit in the middle, and the stationary panel clone sits on top—while live zooming windows remain above `_bgLayer` in `overviewRoot`.
  - **Keeping Clones Sharp & Flicker-Free:** Real Overview controls are held at `opacity = 1` (`1 / 255` alpha) during `0 ↔ 1` so Mutter continuously allocates and paints their offscreen textures without showing the originals above `_bgLayer`. Meanwhile, `ws._background` is guarded at `opacity = 0` via `'notify::opacity'` so GNOME Shell never flashes the real wallpaper over the panel clone, and `bgClone` geometry tracks `ws._background`'s allocation, scale, and translation signals directly.
  - **Settling into States `1` & `2` (`stateAdjustment.value >= 0.99`):** Once the zoom finishes, `_bgLayer` is torn down and the real interactive panel and Overview controls are restored in `uiGroup` so dash clicks, search typing, and App Grid layouts run 100% natively.

### 4. Horizontal Workspace Switches (`src/workspace-switch-*.js`)

`WorkspaceAnimationController` is hooked via `InjectionManager` (`_prepareWorkspaceSwitch` / `_finishWorkspaceSwitch`) to support three transition behaviors:

- **Panel on Top (`reparent` — `src/workspace-switch-reparent.js`):** Restores the real panel to `uiGroup` above the sliding workspaces with zero clones.
- **Panel in Workspace (`clone` — `src/workspace-switch-clone.js`):** Attaches a non-reactive `Clutter.Clone` of the panel inside each sliding `WorkspaceGroup` above `wsGroup._background` and below windows.
- **Panel Stationary Below Windows (`reparent-below-windows` — `src/workspace-switch-below-windows.js`):** Inserts `_wsSwitchBgLayer` below `monitorGroup` in `uiGroup` and stacks the real panel between `_wsSwitchBgLayer` and the sliding windows. Depending on the **Keep wallpaper stationary** toggle, `_wsSwitchBgLayer` either animates synced wallpaper clones underneath the stationary panel or holds the active workspace's `_background` fixed while only windows slide across.

---

## Core Subsystems

### State Machine & Priority (`extension.js`)
`PanelBelowWindowsExtension._getActiveMode()` resolves the active shell state in strict priority order:
1. **`overview`** (`Main.overview.visible`)
2. **`workspace-switch`** (`WorkspaceAnimationController` transition active)
3. **`desktop`** (default state)

Rapid compositor signals (`restacked`, `child-added`, `notify::allocation`, `notify::focus-window`) are debounced via low-priority `GLib.idle_add` callbacks (`_scheduleModeSync` and `_scheduleInputRegionSync`).

### Button-Only Click-Through & Private Chrome Tracking (`extension.js`)
By default, `Main.layoutManager.panelBox` registers a full-width stage input region across the top of the screen, blocking pointer events on windows underneath empty panel space:
1. `setPanelContainersReactive(actor, false)` disables `reactive` on `panelBox`, `Main.panel`, and `_leftBox`/`_centerBox`/`_rightBox`, and sets `affectsStruts: false` and `affectsInputRegion: false` on the panel container.
2. `_collectInteractiveWidgets()` walks the panel boxes to collect only visible, reactive buttons (Activities, clock, system indicators, AppIndicators).
3. `_syncInputRegions()` registers each individual button via `Main.layoutManager._trackActor(widget, { affectsStruts: false, affectsInputRegion: true })` and calls `lm._queueUpdateRegions()`.
   * *Note on private APIs:* `Main.layoutManager._trackedActors`, `_findActor`, `_trackActor`, and `_untrackActor` are used directly because public `addChrome`/`removeChrome` reparents actors into `uiGroup`, which would break `Main.panel`'s internal box layout and alter Z-order.

### Clone Pointer Forwarding (`src/desktop-clone-below.js`)
In `clone-below` mode, `_onClonePointerEvent()` intercepts `MOTION`, `ENTER`, `LEAVE`, `BUTTON_PRESS`, `BUTTON_RELEASE`, `TOUCH_BEGIN`, `TOUCH_END`, and `SCROLL` events on the `Clutter.Clone`:
* `_findRealPanelTargetAt(panelActor, stageX, stageY)` walks the hidden real panel tree to find the deepest visible button under the cursor.
* Temporarily sets `target.reactive = true` to dispatch the event or toggle its `PopupMenu`, keeping `target.reactive = true` while a menu remains open (`_ensureTargetReactiveWhileMenuOpen`).

### Focus Deferral (`OverviewBaseHandler` in `src/desktop-helper.js`)
When a user launches an application from Overview, `onWindowCreated()` tracks the new `Meta.Window` and defers `Main.activateWindow()` until Overview finishes closing (`hidden` signal) so window focus isn't lost during the transition.

### Preferences & Live Stylesheet Hot-Reloading (`prefs.js`, `src/css-helpers.js`, `extension.js`)
* **Presets & Mode Controls (`prefs.js`):** Offers three built-in presets (*Stationary Below Windows*, *Workspace-Bound*, *Compatibility*) plus a *Custom* option that reveals individual radio groups for Overview and Workspace Switch behaviors.
* **Async Stylesheet Management (`src/css-helpers.js`):** `StylesheetManager` uses `Gio._promisify` (`load_contents_async`, `replace_contents_async`, `delete_async`) with a serialized promise chain (`_writeChain`) to read, parse (`getCssProperty`, `parseRgba`, `parseBorder`), and update `~/.config/<uuid>/stylesheet.css` without blocking the GTK main thread.
* **Live Theme Reload (`extension.js`):** Watches `~/.config/<uuid>/` with `Gio.FileMonitor` (`monitor_directory`) and hot-swaps the active stylesheet on `St.ThemeContext` whenever `stylesheet.css` is created, modified, or deleted.

---

## Lifecycle & Cleanup (`disable()`)
When the extension is disabled or locked:
1. Cancels pending `GLib.idle_add` sources (`_modeSyncIdleId`, `_inputSyncIdleId`) and `Gio.FileMonitor`.
2. Unloads the custom user `stylesheet.css` from `St.ThemeContext`.
3. Calls `.destroy()` on all active mode handlers to destroy temporary `Clutter.Actor` / `Clutter.Clone` layers and disconnect handler signals.
4. Calls `.clear()` on all three `InjectionManager` instances to revert prototype overrides (`Workspace._init`, `WorkspacesView._init`, `WorkspaceAnimationController`).
5. Untracks all panel buttons from `Main.layoutManager` and restores all managed panels to `uiGroup` with their original `reactive`, `affectsStruts`, and `affectsInputRegion` properties.
