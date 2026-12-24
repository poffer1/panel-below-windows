# Panel Below Windows

GNOME's top panel is great as it is, and this extension just tweaks it a little. It places the top panel **below** application windows so they can use the full screen height, while keeping panel buttons clickable and letting clicks pass through to the Desktop.
![itermnal floats over panel area](./images/image.png)
![overview mode starting](./images/image2.png)
![workspace transition](./images/image3.png)

## Preset Modes

You can pick between three transition presets in the extension preferences to control how the top panel behaves during Overview and Workspace switches:

* **Stationary Below Windows (Default):** Places the top panel below windows.
* **Workspace-Bound:** Clones the top panel to each individual Workspace.
* **Compatibility (Zero-Clone):** Only places the top panel below windows in Desktop mode.

## Panel Transparency (`stylesheet.css`)

The extension includes a `stylesheet.css` file that makes the top panel semi-transparent so your wallpaper shows cleanly below it. You can edit `stylesheet.css` directly if you want to adjust the opacity, color, or border styling.

## Architecture & Implementation

For details on how the Clutter scene-graph Z-order and transitions are implemented across modes, see [ARCHITECTURE.md](ARCHITECTURE.md).
