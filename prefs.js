import Adw from 'gi://Adw';
import Gio from 'gi://Gio';
import Gtk from 'gi://Gtk';
import { ExtensionPreferences } from 'resource:///org/gnome/Shell/Extensions/js/extensions/prefs.js';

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
function addRadioOptionGroup(page, settings, { title, description, key, options }) {
    const group = new Adw.PreferencesGroup({
        title,
        description,
    });
    page.add(group);

    const currentValue = settings.get_string(key);
    let leaderButton = null;
    const buttonsByValue = new Map();

    for (const { value, label } of options) {
        const radio = new Gtk.CheckButton({
            valign: Gtk.Align.CENTER,
            active: value === currentValue,
        });

        if (leaderButton)
            radio.set_group(leaderButton);
        else
            leaderButton = radio;

        const row = new Adw.ActionRow({
            title: label,
            activatable_widget: radio,
        });
        row.add_prefix(radio);

        radio.connect('toggled', () => {
            if (radio.get_active() && settings.get_string(key) !== value)
                settings.set_string(key, value);
        });

        buttonsByValue.set(value, radio);
        group.add(row);
    }

    settings.connect(`changed::${key}`, () => {
        const updated = settings.get_string(key);
        const btn = buttonsByValue.get(updated);
        if (btn && !btn.get_active())
            btn.set_active(true);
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
    fillPreferencesWindow(window) {
        const settings = this.getSettings();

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
            subtitle: 'Push Overview elements away from panels in UI Group mode without enabling struts',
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
        settings.connect('changed::overview-mode', updatePaddingRowSensitivity);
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
        settings.connect('changed::workspace-switch-mode', updateStationaryBgSensitivity);
        optionsGroup.add(stationaryBgRow);

        const desktopCloneRow = new Adw.SwitchRow({
            title: 'Use panel clone on desktop',
            subtitle: 'Keep real panel in UI group and render a clone below windows instead of reparenting',
            active: settings.get_string('desktop-mode') === 'clone-below',
        });
        desktopCloneRow.connect('notify::active', () => {
            const targetMode = desktopCloneRow.active ? 'clone-below' : 'reparent';
            if (settings.get_string('desktop-mode') !== targetMode)
                settings.set_string('desktop-mode', targetMode);
        });
        settings.connect('changed::desktop-mode', () => {
            const isClone = settings.get_string('desktop-mode') === 'clone-below';
            if (desktopCloneRow.active !== isClone)
                desktopCloneRow.active = isClone;
        });
        optionsGroup.add(desktopCloneRow);

        // 2. Custom Radio Button Groups (Shown only when 'Custom' preset is selected)
        const overviewGroup = addRadioOptionGroup(page, settings, {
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

        const wsSwitchGroup = addRadioOptionGroup(page, settings, {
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
            settings.connect(`changed::${key}`, syncPresetSelection);
    }
}
