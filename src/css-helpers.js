import Gdk from 'gi://Gdk';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

Gio._promisify(Gio.File.prototype, 'load_contents_async', 'load_contents_finish');
Gio._promisify(Gio.File.prototype, 'replace_contents_async', 'replace_contents_finish');
Gio._promisify(Gio.File.prototype, 'delete_async', 'delete_finish');

export const CSS_SELECTORS = {
    panel: '#panel,\n#panel:overview',
    fg: '#panel .panel-button,\n#panel .panel-button .system-status-icon,\n#panel .panel-button StIcon',
    fgHover: '#panel .panel-button:hover,\n#panel .panel-button:hover .system-status-icon,\n#panel .panel-button:hover StIcon',
    fgActive: '#panel .panel-button:active,\n#panel .panel-button:active .system-status-icon,\n#panel .panel-button:active StIcon',
    btn: '#panel .panel-button',
    btnHover: '#panel .panel-button:hover',
    btnActive: '#panel .panel-button:active',
    dot: '#panel .workspace-dot',
};

function escapeRegex(str) {
    return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function getCssProperty(css, selector, prop, fallback) {
    const blockRegex = new RegExp(`${escapeRegex(selector)}\\s*\\{([^}]*)\\}`);
    const blockMatch = css.match(blockRegex);
    if (!blockMatch)
        return fallback;
    const propRegex = new RegExp(`(?:^|;|\\s)${escapeRegex(prop)}\\s*:\\s*([^;]+);`);
    const propMatch = blockMatch[1].match(propRegex);
    return propMatch ? propMatch[1].trim() : fallback;
}

export function setCssProperty(css, selector, prop, value) {
    const blockRegex = new RegExp(`(${escapeRegex(selector)}\\s*\\{)([^}]*)(\\})`);
    return css.replace(blockRegex, (_match, open, body, close) => {
        const propRegex = new RegExp(`(\\s*${escapeRegex(prop)}\\s*:\\s*)([^;]+)(;)`);
        if (propRegex.test(body))
            return open + body.replace(propRegex, `$1${value}$3`) + close;
        return `${open}${body.trimEnd()}\n    ${prop}: ${value};\n${close}`;
    });
}

export function parseRgba(str, fallback = 'rgba(0,0,0,0)') {
    str = str === 'transparent' ? 'rgba(0,0,0,0)' : str;
    const rgba = new Gdk.RGBA();
    if (!rgba.parse(str))
        rgba.parse(fallback);
    return rgba;
}

export function formatRgba(rgba) {
    const r = Math.round(rgba.red * 255);
    const g = Math.round(rgba.green * 255);
    const b = Math.round(rgba.blue * 255);
    const a = Number(rgba.alpha.toFixed(2));
    return `rgba(${r}, ${g}, ${b}, ${a})`;
}

export function parseBorder(str) {
    const match = str.match(/^(\d+)px\s+\w+\s+(.+)$/);
    return match ? [+match[1], match[2]] : [0, '#fff'];
}

export function extractShadowAlpha(shadowStr, fallback = 0.6) {
    const match = shadowStr.match(/rgba\(\s*\d+\s*,\s*\d+\s*,\s*\d+\s*,\s*([0-9.]+)\s*\)/);
    return match ? parseFloat(match[1]) : fallback;
}

export class StylesheetManager {
    constructor(extensionDir, uuid) {
        this._defaultCssFile = extensionDir.get_child('stylesheet.css');
        this._userConfigDir = Gio.File.new_for_path(
            GLib.build_filenamev([GLib.get_user_config_dir(), uuid])
        );
        this._userCssFile = this._userConfigDir.get_child('stylesheet.css');
        this._defaultCssCache = null;
        this._writeChain = Promise.resolve();
    }

    async loadDefaultCss() {
        if (this._defaultCssCache === null) {
            const [bytes] = await this._defaultCssFile.load_contents_async(null);
            this._defaultCssCache = new TextDecoder().decode(bytes);
        }
        return this._defaultCssCache;
    }

    async readCss() {
        try {
            const [bytes] = await this._userCssFile.load_contents_async(null);
            return new TextDecoder().decode(bytes);
        } catch {
            return this.loadDefaultCss();
        }
    }

    updateCss(mutator) {
        this._writeChain = this._writeChain.then(async () => {
            const current = await this.readCss();
            const updated = mutator(current);
            GLib.mkdir_with_parents(this._userConfigDir.get_path(), 0o755);
            await this._userCssFile.replace_contents_async(
                new TextEncoder().encode(updated),
                null,
                false,
                Gio.FileCreateFlags.REPLACE_DESTINATION,
                null
            );
        }).catch(e => logError(e, 'Failed to update user stylesheet.css'));
        return this._writeChain;
    }

    async resetCss() {
        await this._writeChain;
        try {
            await this._userCssFile.delete_async(GLib.PRIORITY_DEFAULT, null);
        } catch (e) {
            if (!e.matches(Gio.IOErrorEnum, Gio.IOErrorEnum.NOT_FOUND))
                logError(e, 'Failed to remove user stylesheet.css');
        }
        return this.loadDefaultCss();
    }
}
