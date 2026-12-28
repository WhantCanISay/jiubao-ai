/* 把酒保现有的内容层接到 hash-router；只恢复可导航状态，不序列化正文、输入框、滚动、焦点或回调。 */
import { OFAI } from '../src/state.js';
import { toast } from '../src/state.js';
import { parseOfaiHash, formatOfaiHash, registerOfaiBase, registerOfaiRoute, registerOfaiShell, registerOfaiContext, startOfaiRouter, inspectOfaiRoute, whenOfaiRouterIdle } from './hash-router.js';

let installed = false;

async function restoreConversationBase(convId) {
    if (!convId) return;
    try {
        if (OFAI.currentConversationId !== convId) {
            const mod = await import('../src/persist.js');
            await mod.switchConversation(convId);
        }
        // 带会话 ID 的地址按约定把侧栏展开并选中它；普通启动仍沿用原来的 lastSidebarOpen。
        if (!OFAI.sidebarOpen) {
            const sb = await import('./sidebar.js');
            sb.openSidebar();
        }
        try { const sb = await import('./sidebar.js'); sb.refreshSidebarSession?.(); } catch { /* 侧栏刷新失败不影响对话已载入 */ }
    } catch (e) {
        try { toast('warning', '地址里的会话没有加载成功，已回到当前会话。'); } catch { /* */ }
        try { console.warn('[酒保] 地址栏会话恢复失败', e && e.message ? e.message : e); } catch { /* */ }
        // 失败不能把用户留在坏地址上；稍后换回仍然有效的当前会话。若根本没有有效会话，由下一次底座同步决定。
        setTimeout(() => { try { const id = OFAI.currentConversationId; if (id) import('./hash-router.js').then((r) => r.resetOfaiToBase(id)); } catch { /* */ } }, 0);
    }
}

export function installOfaiHashRoutes() {
    if (installed) return;
    installed = true;
    registerOfaiContext({ visible: () => !!OFAI.sidebarOpen, currentId: () => OFAI.currentConversationId || null });
    registerOfaiBase(restoreConversationBase);
    registerOfaiShell({
        open: async () => {
            try { const sb = await import('./sidebar.js'); if (!OFAI.sidebarOpen || !document.body.classList.contains('ofai-open')) sb.openSidebar(); } catch { /* 壳打开失败仍由调用方处理 */ }
        },
        close: async () => {
            try {
                if (OFAI.sidebarOpen || document.body.classList.contains('ofai-open')) {
                    const sb = await import('./sidebar.js');
                    if (typeof sb.closeSidebarForRoute === 'function') sb.closeSidebarForRoute(); else sb.toggleSidebar();
                }
            } catch { /* 壳关闭失败不回滚路由 */ }
        },
    });
    registerOfaiRoute('settings', async (entry) => {
        let m;
        try { m = await import('./settings.js'); } catch { return; }
        if (!entry) { m.closeSettingsForRoute(); return; }
        const open = !!document.getElementById('ofai-settings-modal');
        if (!open) await m.showSettings({ fromRoute: true });
        // 桌面 settings/ 已在路由层规范成 general；手机 settings/ 的 value 是 null，保留目录不清空。
        if (entry.value) m.applySettingsRoute(entry.value);
        else if (open) m.applySettingsRoute(null);
    });
    registerOfaiRoute('about', async (entry) => {
        let m;
        try { m = await import('./about.js'); } catch { return; }
        if (!entry) { m.closeAbout({ fromRoute: true }); return; }
        m.openAbout({ fromRoute: true, tab: entry.value || 'net' });
    });
    registerOfaiRoute('sessions', async (entry) => {
        let m;
        try { m = await import('./session-manager.js'); } catch { return; }
        if (!entry) { m.closeSessionManagerForRoute?.(); return; }
        const open = document.getElementById('ofai-sm-modal')?.classList.contains('on');
        if (!open) await m.openSessionManager({ fromRoute: true });
        else m.refreshSessionManagerForRoute?.();
    });
    registerOfaiRoute('files', async (entry) => {
        let m;
        try { m = await import('./file-drawer.js'); } catch { return; }
        if (!entry) { m.closeFileDrawer({ fromRoute: true }); return; }
        if (!m.drawerOpen()) await m.openFileDrawer({ fromRoute: true });
    });
    registerOfaiRoute('preview', async (entry) => {
        let m;
        try { m = await import('./file-drawer.js'); } catch { return; }
        if (!entry) { m.closePreviewPage({ fromRoute: true }); return; }
        if (!m.onPreviewPage()) m.openPreviewPage({ fromRoute: true });
    });
    startOfaiRouter();
}

/** 只在空 hash 时补上会话底座；显式 /ofai/… 地址由路由恢复，别家的 hash 一律不碰。 */
export function seedOfaiConversationHash() {
    const raw = location.hash || '';
    if (!raw || raw === '#') return false;
    return false;
}

/** AI/插件自己刷新前可调：把当前真实会话与当前模态层写进地址；无会话时保留根。 */
export async function syncCurrentConversationToHash() {
    const r = inspectOfaiRoute();
    if (!OFAI.sidebarOpen) return false;
    if (!OFAI.currentConversationId) return false;
    if (!r.started) return false;
    const raw = location.hash || '';
    if (raw && raw !== '#' && !(raw === '#/ofai' || raw.startsWith('#/ofai/'))) {
        // 采用别家路由时不覆盖；之后用户在酒保点击内容才 claim。
        return false;
    }
    if (r.hash.owned && !r.hash.convId) return false; // 明确无会话的 /ofai/settings/；不强行添底座
    await whenOfaiRouterIdle();
    const m = await import('./hash-router.js');
    if (inspectOfaiRoute().applying) await new Promise((r) => setTimeout(r, 0));
    return m.syncOfaiConversation(OFAI.currentConversationId);
}

export { parseOfaiHash, formatOfaiHash };
