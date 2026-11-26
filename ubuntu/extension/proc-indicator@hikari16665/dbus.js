/* D-Bus 服务端：扩展导出 io.github.procindicator.Overlay，Python 侧是客户端。
 *
 * 接口（与 docs/ubuntu-26.04-port.md §4.1 冻结的契约一致）：
 *   PushCard(s payload)   卡片 JSON
 *   ApplyStyle(s payload) 样式 JSON
 *   Ping() -> s version
 */
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

export const BUS_NAME = 'io.github.procindicator.Overlay';
export const OBJECT_PATH = '/io/github/procindicator/Overlay';
export const IFACE_NAME = 'io.github.procindicator.Overlay';
export const PROTOCOL_VERSION = '1';

const ERROR_NAME = 'io.github.procindicator.Overlay.Error';

const IFACE_XML = `
<node>
  <interface name="io.github.procindicator.Overlay">
    <method name="PushCard">
      <arg type="s" name="payload" direction="in"/>
    </method>
    <method name="ApplyStyle">
      <arg type="s" name="payload" direction="in"/>
    </method>
    <method name="Ping">
      <arg type="s" name="version" direction="out"/>
    </method>
  </interface>
</node>`;

export class OverlayDBus {
    /**
     * @param {object} overlay 需要 pushCard(payload) 的对象（overlay.js 的 Overlay）
     * @param {(style: object) => void} onStyle ApplyStyle 回调
     */
    constructor(overlay, onStyle) {
        this._overlay = overlay;
        this._onStyle = onStyle;
        this._connection = null;
        this._registrationId = 0;
        this._ownerId = 0;
        this._exported = false;
    }

    export() {
        if (this._exported)
            return;
        this._connection = Gio.DBus.session;
        const node = Gio.DBusNodeInfo.new_for_xml(IFACE_XML);
        this._registrationId = this._connection.register_object(
            OBJECT_PATH,
            node.interfaces[0],
            (conn, sender, path, iface, method, params, invocation) =>
                this._handleCall(conn, sender, path, iface, method, params, invocation),
            null,
            null);

        this._ownerId = Gio.bus_own_name_on_connection(
            this._connection,
            BUS_NAME,
            Gio.BusNameOwnerFlags.NONE,
            () => console.debug('proc-indicator: D-Bus 名字已获得 ' + BUS_NAME),
            () => console.warn('proc-indicator: D-Bus 名字丢失 ' + BUS_NAME));
        this._exported = true;
    }

    unexport() {
        if (!this._exported)
            return;
        this._exported = false;
        try {
            if (this._ownerId) {
                Gio.bus_unown_name(this._ownerId);
                this._ownerId = 0;
            }
        } catch (e) {
            logError(e, 'proc-indicator: 释放 D-Bus 名字失败');
        }
        try {
            if (this._registrationId && this._connection) {
                this._connection.unregister_object(this._registrationId);
                this._registrationId = 0;
            }
        } catch (e) {
            logError(e, 'proc-indicator: 注销 D-Bus 对象失败');
        }
        this._connection = null;
    }

    _handleCall(_conn, _sender, _path, _iface, method, params, invocation) {
        try {
            switch (method) {
            case 'PushCard': {
                const [payload] = params.deepUnpack();
                const card = JSON.parse(String(payload));
                this._overlay.pushCard(card);
                invocation.return_value(null);
                break;
            }
            case 'ApplyStyle': {
                const [payload] = params.deepUnpack();
                const style = JSON.parse(String(payload));
                this._onStyle(style);
                invocation.return_value(null);
                break;
            }
            case 'Ping':
                invocation.return_value(new GLib.Variant('(s)', [PROTOCOL_VERSION]));
                break;
            default:
                invocation.return_dbus_error(ERROR_NAME, `未知方法 ${method}`);
                break;
            }
        } catch (e) {
            logError(e, `proc-indicator: D-Bus 方法 ${method} 失败`);
            try {
                invocation.return_dbus_error(ERROR_NAME, String(e.message || e));
            } catch (_e) {
                // invocation 可能已经回复
            }
        }
    }
}
