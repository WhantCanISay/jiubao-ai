// 密钥专用通道。
//
// 设计要点（这是整套"红线1"修复的核心）：
//  - 值永远不经过模型。AI 只能给**密钥名**，值由用户在一个只有他能看见的输入框里亲自填，
//    插件自己写进酒馆密钥库，然后只把「名字 + 成功/失败」还给模型。
//  - 绝不在任何返回值、日志、工具结果里放进值。list 只返回名字。
//
// 为什么不能走普通问卷：ask_user 的答案会随工具结果回到模型上下文里（这是它的正常行为），
// 所以密钥值一旦进了普通问卷，就等于直接念给模型听了。因此值必须由本模块就地消费掉，
// 不能出现在返回给模型的 answers/summary 里（ask.js 的 secret 题型负责把值摘掉）。
import { getCtx } from './env.js';
import { addLog } from '../ui/log.js';

const BASE = '/api/secrets';

function headers() {
    const ctx = getCtx();
    try {
        if (typeof ctx.getRequestHeaders === 'function') return ctx.getRequestHeaders();
    } catch { /* 用默认头 */ }
    return { 'Content-Type': 'application/json' };
}

async function post(path, body) {
    const res = await fetch(BASE + path, {
        method: 'POST',
        headers: headers(),
        body: JSON.stringify(body || {}),
    });
    if (!res.ok) {
        const text = await res.text().catch(() => '');
        const e = new Error('酒馆密钥接口 ' + path + ' 返回 HTTP ' + res.status
            + (text ? '：' + text.slice(0, 200) : ''));
        e.status = res.status;
        throw e;
    }
    return res.json().catch(() => ({}));
}

/**
 * 列出密钥名。**只返回名字**，值在这一层就被丢掉了，绝不外传。
 * 酒馆可能因为 allowKeysExposure=false 而拒绝 /view，此时给出可操作的说明而不是瞎猜。
 */
export async function listSecretNames() {
    let data;
    try {
        data = await post('/view', {});
    } catch (e) {
        if (e.status === 403) {
            throw new Error('酒馆已关闭密钥读取（allowKeysExposure=false），因此无法列出密钥名称。'
                + '仍可由用户提供密钥名称，'
                + '再用 secret action=set name=<那个名字> 请用户填写密钥值。');
        }
        throw e;
    }
    if (!data || typeof data !== 'object' || Array.isArray(data)) {
        throw new Error('密钥接口返回的内容不符合预期，未能列出密钥名称。可用 secret action=set 直接指定名称。');
    }
    const names = Object.keys(data).filter((k) => k && k !== 'allowKeysExposure').sort();
    addLog('列出密钥名', { count: names.length });
    return names;
}

/** 写入一个密钥。value 只在这里出现，调用方保证不把它放进任何返回给模型的东西里。 */
export async function writeSecret(name, value) {
    const key = String(name || '').trim();
    if (!key) throw new Error('填写密钥名称。');
    if (value == null || String(value) === '') throw new Error('填写密钥值。');
    await post('/write', { key, value: String(value) });
    addLog('已写入密钥', { name: key });
    return { ok: true, name: key };
}

export async function deleteSecret(name) {
    const key = String(name || '').trim();
    if (!key) throw new Error('缺少密钥名');
    await post('/delete', { key });
    addLog('已删除密钥', { name: key });
    return { ok: true, name: key };
}

/** 这个密钥名当前有没有值（只回答有/没有，不返回值）。 */
export async function secretExists(name) {
    try {
        const names = await listSecretNames();
        return names.includes(String(name || '').trim());
    } catch {
        return null;   // 问不出来就说不知道，不要瞎答
    }
}
