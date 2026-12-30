import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import GObject from 'gi://GObject';
import Pango from 'gi://Pango';
import St from 'gi://St';

import {Extension} from 'resource:///org/gnome/shell/extensions/extension.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as PanelMenu from 'resource:///org/gnome/shell/ui/panelMenu.js';
import * as PopupMenu from 'resource:///org/gnome/shell/ui/popupMenu.js';
import {Slider} from 'resource:///org/gnome/shell/ui/slider.js';

const BAT_PATH = '/sys/class/power_supply/BAT0';
const ADP_PATH = '/sys/class/power_supply/ADP1';
const CHARGE_LIMIT_BIN = '/usr/local/bin/macbook-charge-limit';
const CHARGE_LIMIT_CONF = '/etc/macbook-charge-limit.conf';

const MIN_LIMIT = 20;
const MAX_LIMIT = 100;
const PRESETS = [60, 70, 75, 80, 100];

const decoder = new TextDecoder('utf-8');

function readSysfsText(path) {
    try {
        const [ok, bytes] = GLib.file_get_contents(path);
        if (!ok)
            return null;
        return decoder.decode(bytes).trim();
    } catch {
        return null;
    }
}

function readSysfsInt(path) {
    const text = readSysfsText(path);
    if (text === null)
        return null;
    const val = Number.parseInt(text, 10);
    return Number.isFinite(val) ? val : null;
}

function runCommandAsync(argv, stdinText = null) {
    return new Promise((resolve, reject) => {
        try {
            let flags = Gio.SubprocessFlags.STDOUT_PIPE | Gio.SubprocessFlags.STDERR_PIPE;
            if (stdinText !== null)
                flags |= Gio.SubprocessFlags.STDIN_PIPE;

            const proc = Gio.Subprocess.new(argv, flags);
            proc.communicate_utf8_async(stdinText, null, (source, res) => {
                try {
                    const [, stdout, stderr] = source.communicate_utf8_finish(res);
                    const ok = source.get_successful();
                    resolve({
                        ok,
                        exitCode: source.get_exit_status(),
                        stdout: (stdout ?? '').trim(),
                        stderr: (stderr ?? '').trim(),
                    });
                } catch (e) {
                    reject(e);
                }
            });
        } catch (e) {
            reject(e);
        }
    });
}

function drawRoundedRect(cr, x, y, w, h, r) {
    const radius = Math.min(r, w / 2, h / 2);
    if (w <= 0 || h <= 0)
        return;
    cr.newSubPath();
    cr.arc(x + w - radius, y + radius, radius, -Math.PI / 2, 0);
    cr.arc(x + w - radius, y + h - radius, radius, 0, Math.PI / 2);
    cr.arc(x + radius, y + h - radius, radius, Math.PI / 2, Math.PI);
    cr.arc(x + radius, y + radius, radius, Math.PI, (3 * Math.PI) / 2);
    cr.closePath();
}

const MacBookBatteryIndicator = GObject.registerClass(
class MacBookBatteryIndicator extends PanelMenu.Button {
    _init(extensionPath) {
        super._init(0.0, 'MacBook Battery & Charge Limit');

        this._extensionPath = extensionPath;
        this._plugGicon = Gio.icon_new_for_string(`${extensionPath}/icons/ac-plug-symbolic.svg`);

        this._destroyed = false;
        this._smcBclm = null;
        this._smcBfcl = null;
        this._chargePct = 0;
        this._healthPct = 0;
        this._updatingSlider = false;
        this._applyingLimit = false;
        this._debounceId = 0;
        this._pollId = 0;

        this._buildPanel();
        this._buildMenu();

        this.menu.connect('open-state-changed', (_menu, isOpen) => {
            if (isOpen)
                this._refreshAll();
            this._restartPolling(isOpen ? 5 : 15);
        });

        this._refreshAll();
        this._restartPolling(15);
    }

    _buildPanel() {
        const box = new St.BoxLayout({
            style_class: 'mb-panel-box',
            y_align: Clutter.ActorAlign.CENTER,
        });

        this._panelIcon = new St.Icon({
            icon_name: 'battery-good-symbolic',
            style_class: 'system-status-icon',
        });

        this._panelLabel = new St.Label({
            text: '…',
            style_class: 'mb-panel-label',
            y_align: Clutter.ActorAlign.CENTER,
        });

        box.add_child(this._panelIcon);
        box.add_child(this._panelLabel);
        this.add_child(box);
    }

    _buildMenu() {
        // 1. Alimentation & Charge (card)
        const powerItem = new PopupMenu.PopupBaseMenuItem({reactive: false, can_focus: false});
        const powerCard = new St.BoxLayout({
            vertical: true,
            x_expand: true,
            style_class: 'mb-card',
        });

        const powerTopRow = new St.BoxLayout({
            vertical: false,
            x_expand: true,
            style_class: 'mb-row',
        });

        this._menuPowerIcon = new St.Icon({
            icon_name: 'battery-good-symbolic',
            style_class: 'mb-menu-icon',
            y_align: Clutter.ActorAlign.CENTER,
        });

        this._powerStatusLabel = new St.Label({
            text: 'Lecture…',
            style_class: 'mb-title',
            x_expand: true,
            y_align: Clutter.ActorAlign.CENTER,
        });

        this._wattsLabel = new St.Label({
            text: '0.0 W',
            style_class: 'mb-watts-pill',
            y_align: Clutter.ActorAlign.CENTER,
        });

        powerTopRow.add_child(this._menuPowerIcon);
        powerTopRow.add_child(this._powerStatusLabel);
        powerTopRow.add_child(this._wattsLabel);
        powerCard.add_child(powerTopRow);

        // Graphical charge progress bar with SMC limit marker
        this._chargeBar = new St.DrawingArea({
            style_class: 'mb-bar-charge',
            x_expand: true,
        });
        this._chargeBar.connect('repaint', area => {
            const cr = area.get_context();
            const [width, height] = area.get_surface_size();
            const radius = height / 2;

            // Track
            drawRoundedRect(cr, 0, 0, width, height, radius);
            cr.setSourceRGBA(1, 1, 1, 0.14);
            cr.fill();

            // Fill
            const fillRatio = Math.max(0, Math.min(1, this._chargePct / 100));
            const fillW = Math.max(fillRatio > 0 ? height : 0, width * fillRatio);
            if (fillW > 0) {
                drawRoundedRect(cr, 0, 0, fillW, height, radius);
                cr.setSourceRGBA(1, 1, 1, 0.92);
                cr.fill();
            }

            // Limit marker
            if (this._smcBclm !== null && this._smcBclm < 100) {
                const limitX = Math.round(width * (this._smcBclm / 100));
                cr.setSourceRGBA(0.1, 0.1, 0.1, 0.85);
                cr.rectangle(limitX - 2, 0, 4, height);
                cr.fill();
                cr.setSourceRGBA(1, 1, 1, 0.95);
                cr.rectangle(limitX - 1, 0, 2, height);
                cr.fill();
            }

            cr.$dispose();
        });
        powerCard.add_child(this._chargeBar);

        this._chargeDetailLabel = new St.Label({
            text: '…',
            style_class: 'mb-muted',
        });
        powerCard.add_child(this._chargeDetailLabel);

        this._limitNoteLabel = new St.Label({
            text: '',
            style_class: 'mb-muted mb-wrap-note',
        });
        this._limitNoteLabel.clutter_text.ellipsize = Pango.EllipsizeMode.NONE;
        this._limitNoteLabel.clutter_text.line_wrap = true;
        this._limitNoteLabel.clutter_text.line_wrap_mode = Pango.WrapMode.WORD_CHAR;
        this._limitNoteLabel.visible = false;
        powerCard.add_child(this._limitNoteLabel);

        powerItem.add_child(powerCard);
        this.menu.addMenuItem(powerItem);

        this.menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());

        // 2. Santé de la batterie (card)
        const healthItem = new PopupMenu.PopupBaseMenuItem({reactive: false, can_focus: false});
        const healthCard = new St.BoxLayout({
            vertical: true,
            x_expand: true,
            style_class: 'mb-card',
        });

        const healthTopRow = new St.BoxLayout({
            vertical: false,
            x_expand: true,
            style_class: 'mb-row',
        });

        const healthTitleLabel = new St.Label({
            text: 'Santé de la batterie',
            style_class: 'mb-title',
            x_expand: true,
            y_align: Clutter.ActorAlign.CENTER,
        });

        this._healthPctLabel = new St.Label({
            text: '…',
            style_class: 'mb-value-strong',
            y_align: Clutter.ActorAlign.CENTER,
        });

        healthTopRow.add_child(healthTitleLabel);
        healthTopRow.add_child(this._healthPctLabel);
        healthCard.add_child(healthTopRow);

        // Graphical health bar
        this._healthBar = new St.DrawingArea({
            style_class: 'mb-bar-health',
            x_expand: true,
        });
        this._healthBar.connect('repaint', area => {
            const cr = area.get_context();
            const [width, height] = area.get_surface_size();
            const radius = height / 2;

            drawRoundedRect(cr, 0, 0, width, height, radius);
            cr.setSourceRGBA(1, 1, 1, 0.14);
            cr.fill();

            const fillRatio = Math.max(0, Math.min(1, this._healthPct / 100));
            const fillW = Math.max(fillRatio > 0 ? height : 0, width * fillRatio);
            if (fillW > 0) {
                drawRoundedRect(cr, 0, 0, fillW, height, radius);
                cr.setSourceRGBA(1, 1, 1, 0.8);
                cr.fill();
            }

            cr.$dispose();
        });
        healthCard.add_child(this._healthBar);

        this._healthDetailLabel = new St.Label({
            text: '…',
            style_class: 'mb-muted',
        });
        healthCard.add_child(this._healthDetailLabel);

        healthItem.add_child(healthCard);
        this.menu.addMenuItem(healthItem);

        this.menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());

        // 3. Limite de charge SMC
        const limitHeaderItem = new PopupMenu.PopupBaseMenuItem({reactive: false, can_focus: false});
        const limitHeaderCard = new St.BoxLayout({
            vertical: false,
            x_expand: true,
            style_class: 'mb-card',
        });

        const limitTitleLabel = new St.Label({
            text: 'Limite de charge SMC',
            style_class: 'mb-title',
            x_expand: true,
            y_align: Clutter.ActorAlign.CENTER,
        });

        this._smcRegsLabel = new St.Label({
            text: 'BCLM=…',
            style_class: 'mb-muted',
            y_align: Clutter.ActorAlign.CENTER,
        });

        limitHeaderCard.add_child(limitTitleLabel);
        limitHeaderCard.add_child(this._smcRegsLabel);
        limitHeaderItem.add_child(limitHeaderCard);
        this.menu.addMenuItem(limitHeaderItem);

        const sliderMenuItem = new PopupMenu.PopupBaseMenuItem({activate: false});
        const sliderBox = new St.BoxLayout({
            vertical: false,
            x_expand: true,
            style_class: 'mb-slider-box',
        });

        this._slider = new Slider(0.75);
        this._slider.x_expand = true;
        this._slider.accessible_name = 'Limite de charge batterie';

        this._sliderValueLabel = new St.Label({
            text: '80 %',
            style_class: 'mb-slider-value',
            y_align: Clutter.ActorAlign.CENTER,
        });

        this._slider.connect('notify::value', () => {
            if (this._updatingSlider)
                return;
            const pct = this._sliderToPercent(this._slider.value);
            this._sliderValueLabel.text = `${pct} %`;
            this._scheduleApplyLimit(pct);
        });

        sliderBox.add_child(this._slider);
        sliderBox.add_child(this._sliderValueLabel);
        sliderMenuItem.add_child(sliderBox);
        this.menu.addMenuItem(sliderMenuItem);

        // Quick preset buttons
        const presetsMenuItem = new PopupMenu.PopupBaseMenuItem({activate: false});
        const presetsBox = new St.BoxLayout({
            style_class: 'mb-presets-box',
            x_expand: true,
        });

        this._presetButtons = new Map();
        for (const pct of PRESETS) {
            const btn = new St.Button({
                label: `${pct} %`,
                style_class: 'mb-preset-btn',
                can_focus: true,
                x_expand: true,
            });
            btn.connect('clicked', () => {
                this._cancelDebounce();
                this._setSliderPercent(pct);
                this._applyLimit(pct);
            });
            presetsBox.add_child(btn);
            this._presetButtons.set(pct, btn);
        }
        presetsMenuItem.add_child(presetsBox);
        this.menu.addMenuItem(presetsMenuItem);

        this._limitFeedbackItem = new PopupMenu.PopupMenuItem('', {reactive: false});
        this._limitFeedbackItem.label.add_style_class_name('mb-muted');
        this._limitFeedbackItem.visible = false;
        this.menu.addMenuItem(this._limitFeedbackItem);

        this.menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());

        // 4. Refresh action
        const refreshItem = new PopupMenu.PopupMenuItem('Actualiser');
        refreshItem.label.add_style_class_name('mb-muted');
        refreshItem.connect('activate', () => this._refreshAll());
        this.menu.addMenuItem(refreshItem);
    }

    _sliderToPercent(value) {
        const raw = MIN_LIMIT + value * (MAX_LIMIT - MIN_LIMIT);
        return Math.max(MIN_LIMIT, Math.min(MAX_LIMIT, Math.round(raw)));
    }

    _percentToSlider(pct) {
        const clamped = Math.max(MIN_LIMIT, Math.min(MAX_LIMIT, pct));
        return (clamped - MIN_LIMIT) / (MAX_LIMIT - MIN_LIMIT);
    }

    _setSliderPercent(pct) {
        this._updatingSlider = true;
        this._slider.value = this._percentToSlider(pct);
        this._sliderValueLabel.text = `${pct} %`;
        this._updatingSlider = false;
        this._updatePresetButtons(pct);
    }

    _updatePresetButtons(activePct) {
        for (const [pct, btn] of this._presetButtons.entries()) {
            if (pct === activePct)
                btn.add_style_class_name('mb-preset-btn-active');
            else
                btn.remove_style_class_name('mb-preset-btn-active');
        }
    }

    _cancelDebounce() {
        if (this._debounceId) {
            GLib.source_remove(this._debounceId);
            this._debounceId = 0;
        }
    }

    _scheduleApplyLimit(pct) {
        this._cancelDebounce();
        this._debounceId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 350, () => {
            this._debounceId = 0;
            this._applyLimit(pct);
            return GLib.SOURCE_REMOVE;
        });
    }

    _restartPolling(seconds) {
        if (this._pollId) {
            GLib.source_remove(this._pollId);
            this._pollId = 0;
        }
        this._pollId = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, seconds, () => {
            this._refreshSysfs();
            return GLib.SOURCE_CONTINUE;
        });
    }

    _refreshAll() {
        this._refreshSysfs();
        this._readSmcLimit();
    }

    _setStatusIcon(iconWidget, isCharging, isOnAcOnly) {
        if (isOnAcOnly) {
            iconWidget.gicon = this._plugGicon;
        } else if (isCharging) {
            iconWidget.gicon = null;
            iconWidget.icon_name = 'battery-good-charging-symbolic';
        } else {
            iconWidget.gicon = null;
            iconWidget.icon_name = 'battery-good-symbolic';
        }
    }

    _refreshSysfs() {
        if (this._destroyed)
            return;

        const acOnline = readSysfsInt(`${ADP_PATH}/online`) === 1;
        const status = readSysfsText(`${BAT_PATH}/status`) ?? 'Unknown';
        const chargeNow = readSysfsInt(`${BAT_PATH}/charge_now`);
        const chargeFull = readSysfsInt(`${BAT_PATH}/charge_full`);
        const chargeDesign = readSysfsInt(`${BAT_PATH}/charge_full_design`);
        const currentNow = readSysfsInt(`${BAT_PATH}/current_now`);
        const voltageNow = readSysfsInt(`${BAT_PATH}/voltage_now`);
        const cycles = readSysfsInt(`${BAT_PATH}/cycle_count`);
        const tempDeci = readSysfsInt(`${BAT_PATH}/temp`);
        const sysCap = readSysfsInt(`${BAT_PATH}/capacity`);

        const chargePct = (chargeNow !== null && chargeFull > 0)
            ? (chargeNow / chargeFull) * 100
            : (sysCap ?? 0);
        this._chargePct = chargePct;
        const chargePctRounded = Math.round(chargePct);

        const watts = (currentNow !== null && voltageNow !== null)
            ? (Math.abs(currentNow) * voltageNow) / 1e12
            : 0;

        const isCharging = status === 'Charging';
        const isOnAcOnly = acOnline && !isCharging;

        // Top bar icon & label
        this._setStatusIcon(this._panelIcon, isCharging, isOnAcOnly);
        this._setStatusIcon(this._menuPowerIcon, isCharging, isOnAcOnly);

        this._panelLabel.text = `${chargePctRounded}%`;

        // Power status card
        if (isCharging) {
            this._powerStatusLabel.text = 'En charge sur secteur';
            this._wattsLabel.text = `+${watts.toFixed(1)} W`;
        } else if (isOnAcOnly) {
            this._powerStatusLabel.text = 'Sur secteur · Charge bloquée';
            this._wattsLabel.text = `${watts.toFixed(1)} W`;
        } else {
            this._powerStatusLabel.text = 'Sur batterie';
            this._wattsLabel.text = `-${watts.toFixed(1)} W`;
        }

        const nowMah = chargeNow !== null ? Math.round(chargeNow / 1000) : '?';
        const fullMah = chargeFull !== null ? Math.round(chargeFull / 1000) : '?';
        const voltsStr = voltageNow !== null ? `${(voltageNow / 1e6).toFixed(2)} V` : '?';
        const tempStr = tempDeci !== null ? `${(tempDeci / 10).toFixed(1)} °C` : '?';
        this._chargeDetailLabel.text =
            `${chargePct.toFixed(1)} % · ${nowMah} / ${fullMah} mAh · ${voltsStr} · ${tempStr}`;

        if (this._smcBclm !== null && chargePctRounded > this._smcBclm) {
            if (isOnAcOnly) {
                this._limitNoteLabel.text =
                    `Dépassement apparent (> ${this._smcBclm} %) : la charge est bien coupée (${watts.toFixed(1)} W), mais la capacité max mesurée d'une batterie usée fluctue.`;
            } else {
                this._limitNoteLabel.text =
                    `Niveau supérieur à la limite (${this._smcBclm} %) : seuil atteint avant le blocage ou calibration batterie.`;
            }
            this._limitNoteLabel.visible = true;
        } else {
            this._limitNoteLabel.visible = false;
        }

        this._chargeBar.queue_repaint();

        // Battery health card
        if (chargeFull !== null && chargeDesign > 0) {
            const healthPct = (chargeFull / chargeDesign) * 100;
            this._healthPct = healthPct;
            const designMah = Math.round(chargeDesign / 1000);
            this._healthPctLabel.text = `${healthPct.toFixed(1)} %`;
            const cyclesStr = cycles !== null ? `${cycles} cycles` : 'Cycles inconnus';
            const sysCapStr = sysCap !== null ? ` · Jauge noyau : ${sysCap} %` : '';
            this._healthDetailLabel.text = `${fullMah} / ${designMah} mAh · ${cyclesStr}${sysCapStr}`;
        } else {
            this._healthPct = 0;
            this._healthPctLabel.text = '—';
            this._healthDetailLabel.text = 'Données de santé indisponibles';
        }
        this._healthBar.queue_repaint();
    }

    async _readSmcLimit() {
        try {
            const res = await runCommandAsync(['sudo', '-n', CHARGE_LIMIT_BIN, 'read']);
            if (this._destroyed)
                return;

            if (!res.ok) {
                this._smcRegsLabel.text = 'erreur SMC';
                this._showFeedback(res.stderr || 'Impossible de lire le SMC', true);
                return;
            }

            const bclmMatch = res.stdout.match(/BCLM=(\d+)/);
            const bfclMatch = res.stdout.match(/BFCL=(\d+)/);
            const bclm = bclmMatch ? Number.parseInt(bclmMatch[1], 10) : null;
            const bfcl = bfclMatch ? Number.parseInt(bfclMatch[1], 10) : null;

            this._smcBclm = bclm;
            this._smcBfcl = bfcl;

            if (bclm !== null) {
                this._smcRegsLabel.text = `BCLM=${bclm} · BFCL=${bfcl ?? '?'}`;
                if (!this._applyingLimit && !this._debounceId)
                    this._setSliderPercent(bclm);
            } else {
                this._smcRegsLabel.text = res.stdout;
            }

            this._refreshSysfs();
        } catch (e) {
            if (!this._destroyed)
                this._showFeedback(`Erreur SMC : ${e.message}`, true);
        }
    }

    async _applyLimit(pct) {
        if (this._destroyed)
            return;

        this._applyingLimit = true;
        this._showFeedback(`Application de la limite à ${pct} %…`, false);

        try {
            const res = await runCommandAsync(['sudo', '-n', CHARGE_LIMIT_BIN, 'set', String(pct)]);
            if (this._destroyed)
                return;

            if (!res.ok) {
                this._showFeedback(`Échec : ${res.stderr || res.stdout}`, true);
                return;
            }

            const confBody =
                `# Battery charge limit percentage.\n# Valid range: 20..100\nLIMIT=${pct}\n`;
            const confRes = await runCommandAsync(['sudo', '-n', 'tee', CHARGE_LIMIT_CONF], confBody);
            if (this._destroyed)
                return;

            if (confRes.ok)
                this._showFeedback(`Limite appliquée (${pct} %) et sauvegardée`, false);
            else
                this._showFeedback(`Limite appliquée (${pct} %), non persistée`, true);

            await this._readSmcLimit();
        } catch (e) {
            if (!this._destroyed)
                this._showFeedback(`Erreur : ${e.message}`, true);
        } finally {
            this._applyingLimit = false;
        }
    }

    _showFeedback(text, isError) {
        this._limitFeedbackItem.label.text = text;
        this._limitFeedbackItem.visible = Boolean(text);
        if (isError)
            this._limitFeedbackItem.label.add_style_class_name('mb-error');
        else
            this._limitFeedbackItem.label.remove_style_class_name('mb-error');
    }

    destroy() {
        this._destroyed = true;
        this._cancelDebounce();
        if (this._pollId) {
            GLib.source_remove(this._pollId);
            this._pollId = 0;
        }
        super.destroy();
    }
});

export default class MacBookBatteryExtension extends Extension {
    enable() {
        this._indicator = new MacBookBatteryIndicator(this.path);
        Main.panel.addToStatusArea(this.uuid, this._indicator);
    }

    disable() {
        this._indicator?.destroy();
        this._indicator = null;
    }
}
