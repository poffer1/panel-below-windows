import Adw from 'gi://Adw';
import Gio from 'gi://Gio';
import Gtk from 'gi://Gtk';
import { ExtensionPreferences } from 'resource:///org/gnome/Shell/Extensions/js/extensions/prefs.js';
import { CSS_SELECTORS, extractShadowAlpha, formatRgba, getCssProperty, parseBorder, parseRgba, setCssProperty, StylesheetManager } from './src/css-helpers.js';

const PRESETS = [
    {
        id: 'stationary-below-windows',
        title: 'Stationary Below Windows',
        values: {
            'overview-mode': 'ui-group-below-windows',
            'workspace-switch-mode': 'reparent-below-windows',
        },
    },
    {
        id: 'workspace-bound',
        title: 'Workspace-Bound',
        values: {
            'overview-mode': 'workspace-clone',
            'workspace-switch-mode': 'clone',
        },
    },
    {
        id: 'compatibility',
        title: 'Compatibility (Zero-Clone)',
        values: {
            'overview-mode': 'ui-group',
            'workspace-switch-mode': 'reparent',
        },
    },
    {
        id: 'custom',
        title: 'Custom',
        values: null,
    },
];

/**
 * Builds an `Adw.PreferencesGroup` of mutually exclusive `Gtk.CheckButton` rows bound to a GSettings string key.
 */
function trackSignal(cleanups, obj, sig, cb) {
    const id = obj.connect(sig, cb);
    cleanups.push(() => obj.disconnect(id));
}

function addRadioOptionGroup(page, settings, cleanups, { title, description, key, options }) {
    const group = new Adw.PreferencesGroup({ title, description });
    page.add(group);
    const currentValue = settings.get_string(key);
    let leaderButton = null;
    const buttonsByValue = new Map();

    for (const { value, label, subtitle } of options) {
        const radio = new Gtk.CheckButton({ valign: Gtk.Align.CENTER, active: value === currentValue });
        if (leaderButton) radio.set_group(leaderButton);
        else leaderButton = radio;

        const row = new Adw.ActionRow({ title: label, subtitle: subtitle ?? '', activatable_widget: radio });
        row.add_prefix(radio);
        radio.connect('toggled', () => {
            if (radio.get_active() && settings.get_string(key) !== value)
                settings.set_string(key, value);
        });
        buttonsByValue.set(value, radio);
        group.add(row);
    }

    trackSignal(cleanups, settings, `changed::${key}`, () => {
        const btn = buttonsByValue.get(settings.get_string(key));
        if (btn && !btn.get_active()) btn.set_active(true);
    });
    return group;
}

/**
 * Returns the index in `PRESETS` matching the current GSettings mode values, or the Custom index.
 */
function findMatchingPresetIndex(settings) {
    for (let i = 0; i < PRESETS.length; i++) {
        const preset = PRESETS[i];
        if (!preset.values)
            continue;

        const matches = Object.entries(preset.values).every(
            ([k, expected]) => settings.get_string(k) === expected
        );

        if (matches)
            return i;
    }

    return PRESETS.length - 1;
}
export default class PanelBelowWindowsPreferences extends ExtensionPreferences {
    /**
     * Populates the Libadwaita preferences window with Presets, Options, and Custom mode groups.
     */
    async fillPreferencesWindow(window) {
        const settings = this.getSettings();
        const cleanups = [];
        window.connect('close-request', () => { cleanups.forEach(fn => fn()); cleanups.length = 0; return false; });

        const page = new Adw.PreferencesPage({
            title: 'General',
            icon_name: 'preferences-system-symbolic',
        });
        window.add(page);

        // 0. Presets Group
        const presetGroup = new Adw.PreferencesGroup({
            title: 'Presets',
            description: 'Choose a preset behavior or select Custom to configure individual modes.',
        });
        page.add(presetGroup);

        const customIndex = PRESETS.length - 1;
        const presetModel = Gtk.StringList.new(PRESETS.map(p => p.title));
        const presetRow = new Adw.ComboRow({
            title: 'Behavior Preset',
            model: presetModel,
            selected: findMatchingPresetIndex(settings),
        });
        presetGroup.add(presetRow);

        // 1. Options Group (3 Toggles always visible)
        const optionsGroup = new Adw.PreferencesGroup({
            title: 'Options',
            description: 'Fine-tune Overview spacing, workspace wallpaper movement, and desktop clone fallback.',
        });
        page.add(optionsGroup);

        const uiGroupPaddingRow = new Adw.SwitchRow({
            title: 'Offset Overview UI from Panel',
            subtitle: 'Move Overview elements down so they do not overlap with panel',
        });
        settings.bind(
            'overview-ui-group-padding',
            uiGroupPaddingRow,
            'active',
            Gio.SettingsBindFlags.DEFAULT
        );

        const updatePaddingRowSensitivity = () => {
            const mode = settings.get_string('overview-mode');
            uiGroupPaddingRow.set_sensitive(mode === 'ui-group' || mode === 'ui-group-below-windows');
        };
        updatePaddingRowSensitivity();
        trackSignal(cleanups, settings, 'changed::overview-mode', updatePaddingRowSensitivity);
        optionsGroup.add(uiGroupPaddingRow);

        const stationaryBgRow = new Adw.SwitchRow({
            title: 'Keep wallpaper stationary',
            subtitle: 'Keep the wallpaper fixed underneath the panel instead of sliding it across workspaces',
        });
        settings.bind(
            'workspace-switch-stationary-bg',
            stationaryBgRow,
            'active',
            Gio.SettingsBindFlags.DEFAULT
        );

        const updateStationaryBgSensitivity = () => {
            stationaryBgRow.set_sensitive(settings.get_string('workspace-switch-mode') === 'reparent-below-windows');
        };
        updateStationaryBgSensitivity();
        trackSignal(cleanups, settings, 'changed::workspace-switch-mode', updateStationaryBgSensitivity);
        optionsGroup.add(stationaryBgRow);

        const desktopCloneRow = new Adw.SwitchRow({
            title: 'Use panel clone on desktop',
            subtitle: 'Alternative approach to move panel below windows',
            active: settings.get_string('desktop-mode') === 'clone-below',
        });
        desktopCloneRow.connect('notify::active', () => {
            const targetMode = desktopCloneRow.active ? 'clone-below' : 'reparent';
            if (settings.get_string('desktop-mode') !== targetMode)
                settings.set_string('desktop-mode', targetMode);
        });
        trackSignal(cleanups, settings, 'changed::desktop-mode', () => {
            const isClone = settings.get_string('desktop-mode') === 'clone-below';
            if (desktopCloneRow.active !== isClone)
                desktopCloneRow.active = isClone;
        });
        optionsGroup.add(desktopCloneRow);

        const styleManager = new StylesheetManager(this.dir, this.uuid);
        let syncingUi = false;
        const updateCss = mutator => { if (!syncingUi) styleManager.updateCss(mutator); };

        const resetBtn = new Gtk.Button({ label: 'Reset', valign: Gtk.Align.CENTER });
        resetBtn.add_css_class('flat');

        const styleGroup = new Adw.PreferencesGroup();
        page.add(styleGroup);

        const appearanceExpander = new Adw.ExpanderRow({
            title: 'Panel Appearance',
            subtitle: 'Customize panel margins, corners, shadows, and colors',
        });
        appearanceExpander.add_suffix(resetBtn);
        styleGroup.add(appearanceExpander);

        const { panel: panelSel, fg: fgSel, fgHover: fgHoverSel, fgActive: fgActiveSel, btn: btnSel, btnHover: btnHoverSel, btnActive: btnActiveSel } = CSS_SELECTORS;

        const addSpin = (title, lower, upper, step, digits, onChange) => {
            const r = new Adw.SpinRow({ title, digits, adjustment: new Gtk.Adjustment({ lower, upper, step_increment: step }) });
            r.connect('notify::value', () => onChange(r.value));
            appearanceExpander.add_row(r);
            return r;
        };
        const addColor = (title, onChange) => {
            const b = new Gtk.ColorDialogButton({ dialog: new Gtk.ColorDialog({ with_alpha: true }), valign: Gtk.Align.CENTER });
            b.connect('notify::rgba', () => onChange(formatRgba(b.rgba)));
            const r = new Adw.ActionRow({ title, use_markup: false });
            r.add_suffix(b);
            appearanceExpander.add_row(r);
            return b;
        };

        const syncMargin = () => updateCss(c => setCssProperty(c, panelSel, 'margin', `${Math.round(topMarginRow.value)}px ${Math.round(sideMarginRow.value)}px 0px ${Math.round(sideMarginRow.value)}px`));
        const topMarginRow = addSpin('Top Margin (px)', 0, 32, 1, 0, syncMargin);
        const sideMarginRow = addSpin('Side Margin (px)', 0, 32, 1, 0, syncMargin);
        const padRow = addSpin('Panel Padding (px)', 0, 24, 1, 0, v => updateCss(c => setCssProperty(c, panelSel, 'padding', `${Math.round(v)}px`)));
        const panelRadiusRow = addSpin('Panel Corner Radius (px)', 0, 48, 1, 0, v => updateCss(c => setCssProperty(c, panelSel, 'border-radius', `${Math.round(v)}px`)));
        const panelBgBtn = addColor('Panel Background', v => updateCss(c => setCssProperty(c, panelSel, 'background-color', v)));
        const syncPBorder = () => updateCss(c => setCssProperty(c, panelSel, 'border', `${Math.round(pBorderW.value)}px solid ${formatRgba(pBorderC.rgba)}`));
        const pBorderW = addSpin('Panel Border Width (px)', 0, 10, 1, 0, syncPBorder);
        const pBorderC = addColor('Panel Border Color', syncPBorder);

        const textColorBtn = addColor('Foreground Color', v => updateCss(c => setCssProperty(c, fgSel, 'color', v)));
        const hoverFgBtn = addColor('Button Hover Foreground', v => updateCss(c => setCssProperty(c, fgHoverSel, 'color', v)));
        const activeFgBtn = addColor('Button Active Foreground', v => updateCss(c => setCssProperty(c, fgActiveSel, 'color', v)));
        const shadowRow = addSpin('Shadow Opacity', 0, 1, 0.05, 2, v => {
            const s = `0 1px 2px rgba(0, 0, 0, ${Number(v.toFixed(2))})`;
            updateCss(c => setCssProperty(setCssProperty(setCssProperty(c, fgSel, 'icon-shadow', s), fgSel, 'text-shadow', s), '#panel .workspace-dot', 'box-shadow', s));
        });

        const btnRadiusRow = addSpin('Button Corner Radius (px)', 0, 99, 1, 0, v => updateCss(c => setCssProperty(c, btnSel, 'border-radius', `${Math.round(v)}px`)));
        const btnBgBtn = addColor('Button Background', v => updateCss(c => setCssProperty(c, btnSel, 'background-color', v)));
        const syncBBorder = () => updateCss(c => setCssProperty(c, btnSel, 'border', `${Math.round(bBorderW.value)}px solid ${formatRgba(bBorderC.rgba)}`));
        const bBorderW = addSpin('Button Border Width (px)', 0, 10, 1, 0, syncBBorder);
        const bBorderC = addColor('Button Border Color', syncBBorder);
        const hoverBtn = addColor('Button Hover Background', v => updateCss(c => setCssProperty(c, btnHoverSel, 'background-color', v)));
        const pressedBtn = addColor('Button Active Background', v => updateCss(c => setCssProperty(c, btnActiveSel, 'background-color', v)));
        const dotBtn = addColor('Workspace Pill Color', v => updateCss(c => setCssProperty(c, '#panel .workspace-dot', 'background-color', v)));

        const syncControls = css => {
            syncingUi = true;
            try {
                const m = getCssProperty(css, panelSel, 'margin', '7px 8px 0 8px').split(/\s+/).map(v => parseInt(v, 10) || 0);
                topMarginRow.value = m[0] ?? 7;
                sideMarginRow.value = m[1] ?? 8;
                padRow.value = parseInt(getCssProperty(css, panelSel, 'padding', '5px'), 10) || 0;
                panelRadiusRow.value = parseInt(getCssProperty(css, panelSel, 'border-radius', '30px'), 10) || 0;
                panelBgBtn.rgba = parseRgba(getCssProperty(css, panelSel, 'background-color', 'rgba(0,0,0,0)'));
                const [pw, pc] = parseBorder(getCssProperty(css, panelSel, 'border', '0px solid #fff'));
                pBorderW.value = pw; pBorderC.rgba = parseRgba(pc, '#fff');

                textColorBtn.rgba = parseRgba(getCssProperty(css, fgSel, 'color', '#fff'), '#fff');
                hoverFgBtn.rgba = parseRgba(getCssProperty(css, fgHoverSel, 'color', 'rgba(255,55,55,1)'), '#ff3737');
                activeFgBtn.rgba = parseRgba(getCssProperty(css, fgActiveSel, 'color', 'rgba(225,25,255,1)'), '#e119ff');
                shadowRow.value = extractShadowAlpha(getCssProperty(css, fgSel, 'text-shadow', '0 1px 2px rgba(0,0,0,0.6)'));

                btnRadiusRow.value = parseInt(getCssProperty(css, btnSel, 'border-radius', '30px'), 10) || 0;
                btnBgBtn.rgba = parseRgba(getCssProperty(css, btnSel, 'background-color', 'rgba(255,120,0,0.01)'));
                const [bw, bc] = parseBorder(getCssProperty(css, btnSel, 'border', '2px solid #3584e4'));
                bBorderW.value = bw; bBorderC.rgba = parseRgba(bc, '#3584e4');
                hoverBtn.rgba = parseRgba(getCssProperty(css, btnHoverSel, 'background-color', 'rgba(53,193,241,0.5)'));
                pressedBtn.rgba = parseRgba(getCssProperty(css, btnActiveSel, 'background-color', 'rgba(26,197,81,0.7)'));
                dotBtn.rgba = parseRgba(getCssProperty(css, '#panel .workspace-dot', 'background-color', '#3584e4'), '#3584e4');
            } finally { syncingUi = false; }
        };

        syncControls(await styleManager.readCss());
        resetBtn.connect('clicked', async () => syncControls(await styleManager.resetCss()));

        // 2. Custom Radio Button Groups (Shown only when 'Custom' preset is selected)
        const overviewGroup = addRadioOptionGroup(page, settings, cleanups, {
            title: 'Overview Behavior',
            description: 'Configure how panels are displayed when Overview is open.',
            key: 'overview-mode',
            options: [
                {
                    value: 'ui-group',
                    label: 'Panel on top',
                    subtitle: 'Keeps panels in the UI group above the Overview',
                },
                {
                    value: 'workspace-clone',
                    label: 'Panel in workspace',
                    subtitle: 'Scales and clips panel clones inside each workspace preview',
                },
                {
                    value: 'ui-group-below-windows',
                    label: 'Panel stationary below windows',
                    subtitle: 'Keeps panels stationary above zooming wallpaper and below zooming windows',
                },
            ],
        });

        const wsSwitchGroup = addRadioOptionGroup(page, settings, cleanups, {
            title: 'Workspace Switch Behavior',
            description: 'Configure how panels transition during horizontal workspace animations.',
            key: 'workspace-switch-mode',
            options: [
                {
                    value: 'reparent',
                    label: 'Panel on top',
                    subtitle: 'Panels stay stationary on top of sliding windows',
                },
                {
                    value: 'clone',
                    label: 'Panel in workspace',
                    subtitle: 'Panel clones slide inside each workspace above wallpaper and below windows',
                },
                {
                    value: 'reparent-below-windows',
                    label: 'Panel stationary below windows',
                    subtitle: 'Keep panels fixed below sliding windows during workspace transitions',
                },
            ],
        });

        const customGroups = [overviewGroup, wsSwitchGroup];
        const updateCustomGroupsVisibility = () => {
            const isCustom = presetRow.selected === customIndex;
            for (const group of customGroups)
                group.visible = isCustom;
        };
        updateCustomGroupsVisibility();

        let applyingPreset = false;
        presetRow.connect('notify::selected', () => {
            updateCustomGroupsVisibility();
            if (applyingPreset)
                return;

            const chosen = PRESETS[presetRow.selected];
            if (!chosen?.values)
                return;

            applyingPreset = true;
            try {
                for (const [key, val] of Object.entries(chosen.values)) {
                    if (settings.get_string(key) !== val)
                        settings.set_string(key, val);
                }
            } finally {
                applyingPreset = false;
            }
        });

        const syncPresetSelection = () => {
            if (applyingPreset)
                return;

            const idx = findMatchingPresetIndex(settings);
            if (presetRow.selected !== idx) {
                applyingPreset = true;
                presetRow.selected = idx;
                applyingPreset = false;
                updateCustomGroupsVisibility();
            }
        };

        for (const key of ['overview-mode', 'workspace-switch-mode'])
            trackSignal(cleanups, settings, `changed::${key}`, syncPresetSelection);
    }
}
