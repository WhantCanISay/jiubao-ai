// 酒馆原生页面的多端只读跟随（客户端保护层）。
// 台架酒馆自身虽有乐观快照/409恢复，但实测两个同聊天的旧缓存直接用 ctx.updateMessages 仍会由后写覆盖。
// 这里在每个使用酒保的页面做两道保护：
//   1) 看到当前操作权属于另一台设备：把酒馆原生聊天区/输入区设为只读并显示谁会操作，插件侧栏仍可看；
//   2) 对方释放操作权后：先从酒馆服务器重新加载当前原生聊天，成功后才解除只读。
// 注意：这是客户端 UI 层保护，不是服务端原子写；未装插件/未刷新到本代码的旧客户端无法被它约束。
import { getCtx, OFAI } from './state.js';
import { peekOperatorRight, operatorIdentity, hasOperatorRight, isOperatorHolderOnline, OP_ONLINE_MS } from './operator-right.js';

const G = {
    installed: false, timer: 0, busy: false, blocked: false, remoteOwner: '', remoteLabel: '',
    lastHandled: '', lastError: '', reloads: 0, blocks: 0, remoteOnline: false, offlineUnblocks: 0, events: [],
};
function ev(o) { G.events.push(Object.assign({ at: Date.now() }, o)); if (G.events.length > 80) G.events.splice(0, G.events.length - 80); }
function mineOwner(owner) {
    const me = operatorIdentity();
    const p = String(owner || '').split('|');
    return p.length >= 2 && p[0] === me.deviceId && p[1] === me.clientId;
}
function ensureStyle() {
    try {
        if (document.getElementById('ofai-native-lock-style')) return;
        const st = document.createElement('style'); st.id = 'ofai-native-lock-style';
        st.textContent = `
html[data-ofai-native-lock="remote"] #chat,
html[data-ofai-native-lock="remote"] #send_form,
html[data-ofai-native-lock="remote"] #send_textarea { pointer-events: none !important; }
html[data-ofai-native-lock="remote"] #chat { opacity: .72; filter: saturate(.8); }
#ofai-native-lock-banner { display:none; position:fixed; z-index:2147483000; left:50%; top:10px; transform:translateX(-50%);
  max-width:min(680px,92vw); padding:10px 16px; border-radius:10px; background:#3a2a12; color:#ffe0a3;
  border:1px solid #b8791f; box-shadow:0 6px 24px rgba(0,0,0,.35); font:14px/1.5 system-ui,sans-serif; pointer-events:none; }
html[data-ofai-native-lock="remote"] #ofai-native-lock-banner { display:block; }`;
        (document.head || document.documentElement).appendChild(st);
    } catch { /* 无 DOM 的测试环境忽略 */ }
}
export function nativeGuardState() {
    return { installed: G.installed, blocked: G.blocked, remoteOwner: G.remoteOwner, remoteLabel: G.remoteLabel, remoteOnline: G.remoteOnline,
        offlineUnblocks: G.offlineUnblocks, lastHandled: G.lastHandled, lastError: G.lastError, reloads: G.reloads, blocks: G.blocks, events: G.events.slice(-20) };
}
function blockFor(tok) {
    ensureStyle();
    G.blocked = true; G.remoteOwner = tok.owner; G.remoteLabel = tok.label || '另一台设备'; G.blocks += 1;
    try { document.documentElement.setAttribute('data-ofai-native-lock', 'remote'); } catch { /* ignore */ }
    try {
        let b = document.getElementById('ofai-native-lock-banner');
        if (!b) { b = document.createElement('div'); b.id = 'ofai-native-lock-banner'; document.body.appendChild(b); }
        b.textContent = '『' + G.remoteLabel + '』正在操作同一账号：酒馆原生聊天现在是只读跟随，等它完成并同步后会自动解除。酒保侧栏仍可查看。';
        const ae = document.activeElement;
        if (ae && typeof ae.blur === 'function' && !ae.closest?.('#ofai-sidebar-root, .ofai-root, .ofai-overlay')) ae.blur();
    } catch { /* ignore */ }
    ev({ ev: 'blocked', owner: tok.owner, label: G.remoteLabel, reason: tok.reason || '' });
}
function unblock(reason) {
    if (!G.blocked) return;
    G.blocked = false; G.remoteOwner = ''; G.remoteLabel = '';
    try { document.documentElement.removeAttribute('data-ofai-native-lock'); } catch { /* ignore */ }
    ev({ ev: 'unblocked', reason });
}
async function reloadNativeFromServer(reason) {
    const c = getCtx();
    try {
        if (c && typeof c.reloadCurrentChat === 'function') { await c.reloadCurrentChat(); G.reloads += 1; ev({ ev: 'reloaded', reason }); return true; }
        if (c && typeof c.refreshChatWriteSnapshotsFromServer === 'function') { await c.refreshChatWriteSnapshotsFromServer(); G.reloads += 1; ev({ ev: 'refreshed-snapshots-only', reason }); return true; }
        G.lastError = 'native-reload-unavailable'; ev({ ev: 'reload-unavailable', reason }); return false;
    } catch (e) { G.lastError = String((e && e.message) || e).slice(0, 160); ev({ ev: 'reload-error', reason, err: G.lastError }); return false; }
}
/**
 * 每拍核对共享操作权：
 * ours → 原生区可用；other active → 只读；other released → 先重新加载原生聊天，再允许写。
 */
export async function pollNativeGuardOnce(opts = {}) {
    if (G.busy) return nativeGuardState();
    G.busy = true;
    try {
        const tok = await peekOperatorRight();
        if (!tok) { if (G.blocked) unblock('no-holder'); return nativeGuardState(); }
        if (!tok.released) {
            if (!mineOwner(tok.owner)) {
                // 只读屏蔽必须跟随真实在线心跳。以前只看 released:true；操作端崩溃/断网后
                // 永远不会写这个标记，其他端就被永久遮住且无法解锁。锁心跳或设备名册心跳
                // 任一在 OP_ONLINE_MS 内更新才继续屏蔽；两者都过期就立刻解除。
                const online = await isOperatorHolderOnline(tok, Date.now(), opts.onlineMs || OP_ONLINE_MS);
                G.remoteOnline = online;
                if (online) blockFor(tok);
                else {
                    if (G.blocked) { unblock('holder-offline'); G.offlineUnblocks += 1; }
                    ev({ ev: 'holder-offline', owner: tok.owner, label: tok.label || '', tokenAt: tok.at || 0 });
                }
            } else { G.remoteOnline = true; if (G.blocked) unblock('own-holder'); }
            return nativeGuardState();
        }
        G.remoteOnline = false;
        // 已释放：若是别的设备刚完成的任务，先重新加载原生聊天再从只读解除。
        const key = tok.owner + '|released';
        if (!mineOwner(tok.owner) && G.lastHandled !== key) {
            if (G.blocked) blockFor(tok); // 保持挡住直到刷新成功
            const ok = await reloadNativeFromServer('remote-released');
            if (!ok && G.blocked) { G.lastError = 'reload-failed-keep-readonly'; return nativeGuardState(); }
            G.lastHandled = key;
        }
        unblock('remote-released');
        return nativeGuardState();
    } finally { G.busy = false; }
}
export function installNativeGuard() {
    if (G.installed) return false;
    if (typeof window === 'undefined' || typeof document === 'undefined') return false;
    try { if (!OFAI || !OFAI.settings || OFAI.settings.accountSyncEnabled === false) { /* 仍安装，真正开关以同步账号开启为准，读不到令牌就是空 */ } } catch { /* ignore */ }
    G.installed = true;
    ensureStyle();
    try { G.timer = setInterval(() => { if (!G.busy && document.visibilityState === 'visible') pollNativeGuardOnce().catch(() => { }); }, 1000); } catch { /* ignore */ }
    pollNativeGuardOnce().catch(() => { });
    return true;
}
export function stopNativeGuardForTest() { if (G.timer) { try { clearInterval(G.timer); } catch { /* ignore */ } G.timer = 0; } G.installed = false; }
