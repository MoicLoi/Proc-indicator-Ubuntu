/* 守护进程管理：扩展 enable() 时拉起 `proc-indicator --publish`，disable() 时杀掉。
 *
 * 这样就不需要 XDG autostart，也不依赖 graphical-session.target（GNOME 下不可靠）。
 * 扩展被重载/崩溃恢复后会自动重新拉起；Python 侧检测到 org.gnome.Shell 消失会自行退出，
 * 两边都做，避免孤儿进程。
 */
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

const RESTART_DELAY_S = 3;
const MISSING_RETRY_S = 10;

export class Daemon {
    constructor() {
        this._proc = null;
        this._active = false;
        this._restartId = 0;
    }

    start() {
        if (this._active)
            return;
        this._active = true;
        this._spawn();
    }

    stop() {
        this._active = false;
        if (this._restartId) {
            GLib.source_remove(this._restartId);
            this._restartId = 0;
        }
        const proc = this._proc;
        this._proc = null;
        if (proc) {
            try {
                proc.force_exit();
            } catch (e) {
                logError(e, 'proc-indicator: 停止守护进程失败');
            }
        }
    }

    _findBinary() {
        const override = GLib.getenv('PROC_INDICATOR_BIN');
        if (override && GLib.file_test(override, GLib.FileTest.IS_EXECUTABLE))
            return override;

        const fromPath = GLib.find_program_in_path('proc-indicator');
        if (fromPath)
            return fromPath;

        const home = GLib.get_home_dir();
        for (const p of [
            `${home}/.local/bin/proc-indicator`,
            '/usr/local/bin/proc-indicator',
            '/usr/bin/proc-indicator',
        ]) {
            if (GLib.file_test(p, GLib.FileTest.IS_EXECUTABLE))
                return p;
        }
        return null;
    }

    _spawn() {
        if (!this._active || this._proc)
            return;
        const bin = this._findBinary();
        if (!bin) {
            console.error('proc-indicator: 找不到 proc-indicator 可执行文件，' +
                '请先运行 ./install.sh（或设置 PROC_INDICATOR_BIN）');
            this._schedule(MISSING_RETRY_S);
            return;
        }

        try {
            this._proc = Gio.Subprocess.new(
                [bin, '--publish'],
                Gio.SubprocessFlags.STDOUT_SILENCE);
        } catch (e) {
            logError(e, 'proc-indicator: 启动守护进程失败');
            this._proc = null;
            this._schedule(RESTART_DELAY_S);
            return;
        }

        console.debug('proc-indicator: 已启动守护进程 ' + bin + ' --publish');
        this._proc.wait_async(null, (proc, res) => {
            let status = -1;
            try {
                status = proc.wait_finish(res);
            } catch (e) {
                // 正常停止时 wait_finish 也可能报错，忽略
            }
            if (this._proc === proc)
                this._proc = null;
            if (!this._active)
                return;
            console.warn(`proc-indicator: 守护进程退出（status=${status}），${RESTART_DELAY_S}s 后重启`);
            this._schedule(RESTART_DELAY_S);
        });
    }

    _schedule(seconds) {
        if (!this._active || this._restartId)
            return;
        this._restartId = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, seconds, () => {
            this._restartId = 0;
            this._spawn();
            return GLib.SOURCE_REMOVE;
        });
    }
}
