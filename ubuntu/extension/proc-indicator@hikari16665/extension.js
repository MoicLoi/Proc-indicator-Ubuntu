/* GNOME Shell 扩展入口：生命周期、D-Bus 导出、守护进程 spawn。
 *
 * Python 侧（proc-indicator --publish）只负责“哪些进程、什么颜色、什么文字”，
 * 本扩展负责“画在哪里、怎么动”。
 */
import {Extension} from 'resource:///org/gnome/shell/extensions/extension.js';

import {Overlay, DEFAULT_STYLE} from './overlay.js';
import {OverlayDBus} from './dbus.js';
import {Daemon} from './daemon.js';

export default class ProcIndicatorExtension extends Extension {
    enable() {
        this._overlay = new Overlay(DEFAULT_STYLE);
        this._dbus = new OverlayDBus(this._overlay, style => {
            try {
                this._overlay.applyStyle(style);
            } catch (e) {
                logError(e, 'proc-indicator: 应用样式失败');
            }
        });
        try {
            this._dbus.export();
        } catch (e) {
            logError(e, 'proc-indicator: 导出 D-Bus 接口失败');
        }

        // 先导出 D-Bus，再拉守护进程：Python 侧一启动就能连上并下发样式。
        this._daemon = new Daemon();
        this._daemon.start();
    }

    disable() {
        if (this._daemon) {
            this._daemon.stop();
            this._daemon = null;
        }
        if (this._dbus) {
            this._dbus.unexport();
            this._dbus = null;
        }
        if (this._overlay) {
            this._overlay.destroy();
            this._overlay = null;
        }
    }
}
