// 浏览器本地数据的账号分区。
//
// 酒馆的用户管理与酒保的 IndexedDB 同处一个页面源。IndexedDB 不会因为宿主换了
// 登录账号就自动换库，因此酒保按「宿主认证的账号」给主库、分片缓存和按账号区分的
// 存储键加命名空间。handle 只取宿主上下文或同源 /api/users/me 的认证结果，不从
// localStorage 自报字段推断，也不用于权限判断（权限始终由宿主服务端决定）。

export const ACCOUNT_STORAGE_VERSION = 'v1';
export const ACCOUNT_LOCAL_PREFIX = 'ofai-acct-v1:';
const LOCAL_OWNER_KEY = 'ofai_storage_owner_v1';

let resolvedScope = '';
let resolvedSource = '';
let resolving = null;

/** 已确定的账号；异步身份尚未解析时为 ''，调用方不得把它当作用户身份做授权。 */
export function resolvedStorageAccount() {
    return resolvedScope;
}

/** 需要长期保留的小型元数据（墓碑、序号、设备标识）用每账号独立键。 */
export function accountLocalKey(key) {
    if (!resolvedScope) return String(key);
    return ACCOUNT_LOCAL_PREFIX + encodeURIComponent(resolvedScope) + ':' + String(key);
}

/**
 * 切换账号时丢掉旧版未分区的临时/同步缓存。旧缓存没有主人标记，不能安全地
 * 自动分给第一个登录的人；只清酒保自己的 localStorage 元数据，不碰 IndexedDB，
 * 也不碰带账号前缀的持久元数据。主库/分片缓存由独立库名隔离。
 */
function dropUnscopedLocalCaches(scope) {
    try {
        if (typeof localStorage === 'undefined' || !localStorage) return;
        const owner = ACCOUNT_LOCAL_PREFIX + encodeURIComponent(scope);
        let previous = null;
        try { previous = localStorage.getItem(LOCAL_OWNER_KEY); } catch { /* 读写被禁就不动 */ }
        if (previous === owner) return;
        const drop = [];
        for (let i = 0; i < localStorage.length; i += 1) {
            const key = localStorage.key(i);
            if (!key || key === LOCAL_OWNER_KEY) continue;
            if (key.startsWith(ACCOUNT_LOCAL_PREFIX)) continue;
            if (key.startsWith('ofai')) drop.push(key);
        }
        for (const key of drop) {
            try { localStorage.removeItem(key); } catch { /* 单个键失败不阻断其余清理 */ }
        }
        try { localStorage.setItem(LOCAL_OWNER_KEY, owner); } catch { /* 存不下时下次仍按未知处理 */ }
    } catch { /* localStorage 不可用，IndexedDB 分区照常工作 */ }
}

function cleanHandle(value) {
    const s = typeof value === 'string' ? value.trim() : '';
    if (!s || s.length > 256) return '';
    return s;
}

function handleFromContext(ctx) {
    try {
        return cleanHandle(ctx?.currentUser?.handle)
            || cleanHandle(ctx?.user?.handle)
            || cleanHandle(ctx?.account?.handle);
    } catch {
        return '';
    }
}

async function readAuthenticatedHandle() {
    let ctx = null;
    try {
        ctx = globalThis.Luker?.getContext?.()
            || globalThis.SillyTavern?.getContext?.()
            || globalThis.getContext?.();
    } catch { /* 下面用同源会话接口 */ }
    const fromCtx = handleFromContext(ctx);
    if (fromCtx) return { handle: fromCtx, source: 'host-context' };
    let timer = null;
    try {
        if (typeof globalThis.fetch !== 'function') return { handle: '', source: 'unavailable' };
        const ctrl = typeof AbortController === 'function' ? new AbortController() : null;
        if (ctrl) timer = setTimeout(() => { try { ctrl.abort(); } catch { /* 已结束 */ } }, 5000);
        const res = await globalThis.fetch('/api/users/me', {
            method: 'GET',
            credentials: 'same-origin',
            cache: 'no-store',
            headers: { Accept: 'application/json' },
            signal: ctrl ? ctrl.signal : undefined,
        });
        if (!res.ok) return { handle: '', source: 'http-' + res.status };
        const data = await res.json();
        const handle = cleanHandle(data?.handle);
        return handle ? { handle, source: '/api/users/me' } : { handle: '', source: 'missing-handle' };
    } catch {
        return { handle: '', source: 'request-failed' };
    } finally {
        if (timer) clearTimeout(timer);
    }
}

/**
 * 当前页面认定的存储账号。一次页面加载只查询一次，避免不同调用拿到不同身份。
 * 返回可读的 handle 供诊断/命名；未知时返回 'local'，仍与旧共享库隔离。
 */
export async function currentStorageAccount() {
    if (resolvedScope) return resolvedScope;
    if (!resolving) {
        resolving = readAuthenticatedHandle().then((r) => {
            resolvedScope = r.handle || 'local';
            resolvedSource = r.source;
            dropUnscopedLocalCaches(resolvedScope);
            return resolvedScope;
        });
    }
    return resolving;
}

/** 把逻辑库名绑定到当前认证账号。encodeURIComponent 让任意 handle 都成为唯一、合法的库名。 */
export async function accountScopedName(baseName) {
    const scope = await currentStorageAccount();
    return String(baseName) + '@account-' + ACCOUNT_STORAGE_VERSION + ':' + encodeURIComponent(scope);
}

/** 诊断/验收用：只报告名称与命中来源，不返回任何认证凭据。 */
export async function accountScopeDiagnostics() {
    const selected = await currentStorageAccount();
    return {
        scope: selected,
        source: resolvedSource,
        workspaceDb: await accountScopedName('ofai-workspaces'),
    };
}
