import { OFAI } from './state.js';

// 浏览器本机的明文缓存。它不进 OFAI.settings，因此 saveSettings / 酒馆账号漫游都不会带上它。
// localStorage 不是保险箱：同源脚本、浏览器扩展和能打开此浏览器资料目录的人都能读到原文。
export const LOCAL_DEEPSEEK_KEY_STORAGE = 'ofai_ds_api_key_local_v1';

const clean = (value) => String(value == null ? '' : value).trim();

/** 旧版「随酒馆账号」那份：位于 extensionSettings['outfield-ai'].dsApiKey，服务端保存的是原文。 */
export function readAccountDeepSeekKey() {
    return clean(OFAI?.settings?.dsApiKey);
}

/** 只在本机浏览器里的那份；读取失败按没有处理，运行时会退回账号那份。 */
export function readLocalDeepSeekKey() {
    try { return clean(globalThis.localStorage?.getItem(LOCAL_DEEPSEEK_KEY_STORAGE)); } catch { return ''; }
}

/**
 * 只负责本机缓存这一份。空字符串 = 删除本机副本（之后自动用账号那份）。
 * 返回成功与否给设置页；不抛异常，不把密钥写进错误消息。
 */
export function writeLocalDeepSeekKey(value) {
    const key = clean(value);
    try {
        const storage = globalThis.localStorage;
        if (!storage) throw new Error('localStorage unavailable');
        if (key) storage.setItem(LOCAL_DEEPSEEK_KEY_STORAGE, key);
        else storage.removeItem(LOCAL_DEEPSEEK_KEY_STORAGE);
        return { ok: true, key, stored: !!key };
    } catch (error) {
        return { ok: false, key: readLocalDeepSeekKey(), stored: false, error };
    }
}

/** 运行时唯一入口：两份都有时只取本机缓存那份，绝不发出账号里的旧值。 */
export function getDeepSeekKey() {
    return readLocalDeepSeekKey() || readAccountDeepSeekKey();
}

/** 只描述来源，不复制密钥；供设置页显示“当前使用哪一份”。 */
export function getDeepSeekKeyStatus() {
    const local = readLocalDeepSeekKey();
    const account = readAccountDeepSeekKey();
    let localAvailable = true;
    try { if (!globalThis.localStorage) localAvailable = false; } catch { localAvailable = false; }
    return {
        source: local ? 'local' : (account ? 'account' : 'none'),
        hasLocal: !!local,
        hasAccount: !!account,
        localAvailable,
        overridesAccount: !!(local && account),
    };
}
