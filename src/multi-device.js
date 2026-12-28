// AI 多端工具：查在线端/当前操作者；把一次受控修改发给本机、指定端或全部在线端，并逐端等回执。
import {
    operatorIdentity, currentOperatorToken, hasOperatorRight, acquireOperatorRight, releaseOperatorRight,
    listKnownDevices, uploadOperatorText, fetchOperatorText, OP_MAGIC,
} from './operator-right.js';
import { hashText } from './util.js';

const CMD_PREFIX = 'ofai-device-cmd-';
const ACK_PREFIX = 'ofai-device-ack-';
const CMD_MAGIC = OP_MAGIC + '-COMMAND';
const REPORT_MAGIC = OP_MAGIC + '-REPORT';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const processed = new Set();

function keyOf(clientId) { return String(clientId || '').replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 48) || 'x'; }
const cmdName = (clientId) => CMD_PREFIX + keyOf(clientId) + '.json';
const ackName = (cmdId) => ACK_PREFIX + String(cmdId).replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 64) + '.json';
const text = (x) => x == null ? '' : (typeof x === 'string' ? x : JSON.stringify(x));

// 统一 device 参数可由任意工具使用（读、写、脚本、联网、待办…），只有广播工具自己不能再递归下发。
// 目标端收到命令后仍必须验证服务器当前操作者就是发令者，再在本机执行并逐端回执。
export function isRemoteRoutableTool(tool) { return !!tool && tool !== 'multi_device_edit'; }

export async function listDevicesTool() {
    const info = await listKnownDevices(30000);
    return JSON.stringify({
        ok: true, note: '同一账号下正在使用酒保的端。操作权每轮可换；online 是最近30秒有在线心跳。编辑共享资料时只有当前操作者能写。',
        self: info.self, operator: info.operator, online: info.devices,
        targetHelp: 'multi_device_edit 的 target 可填 local / all / 端名(label) / 窗口 clientId 或它们的唯一前缀。',
    }, null, 2);
}

async function waitAck(cmdId, timeoutMs = 18000) {
    const t0 = Date.now();
    while (Date.now() - t0 < timeoutMs) {
        let a = null;
        try { a = JSON.parse(await fetchOperatorText(ackName(cmdId) + '?_=' + Date.now())); } catch { a = null; }
        if (a && a.magic === REPORT_MAGIC && a.cmdId === cmdId) return a;
        await sleep(350);
    }
    return null;
}

/**
 * AI 工具入口。工具本身已经在生成持有操作权时调用；若直接调用则临时申请。
 * 支持 target=local/all/端名/ID；同一时刻只允许一个持有者，远端执行的是同一个受限编辑工具。
 */
export async function multiDeviceEdit(args = {}, execOpts = {}) {
    const tool = String(args.tool || '');
    if (!isRemoteRoutableTool(tool)) {
        return JSON.stringify({ ok: false, error: '这个工具不能经统一端选择再次下发（避免递归广播）：' + tool });
    }
    const toolArgs = args.args && typeof args.args === 'object' ? args.args : {};
    const target = String(args.device || args.target || execOpts.target || 'operator').trim();
    let acquired = null;
    if (!hasOperatorRight()) {
        const r = await acquireOperatorRight({ reason: 'multi-device:' + tool, keepAlive: true });
        if (!r || !r.granted) return JSON.stringify({ ok: false, error: '另一台设备正在操作，不能广播修改', outcome: r && r.outcome || '' });
        acquired = r.token || null;
    }
    try {
        const token = currentOperatorToken();
        const authOwner = token ? token.owner : '';
        const info = await listKnownDevices(30000);
        const me = info.self;
        const all = info.devices.slice();
        const norm = target.toLowerCase();
        let chosen = [];
        if (norm === 'local' || norm === 'self' || norm === '本机' || norm === 'operator' || norm === '操作端' || norm === 'auto') chosen = [me];
        else if (norm === 'all' || norm === '全部' || norm === '全部端') chosen = all;
        else {
            chosen = all.filter((d) => d.label === target || d.clientId === target || d.deviceId === target || d.label.toLowerCase() === norm || d.clientId.startsWith(target) || d.deviceId.startsWith(target));
        }
        if (!chosen.length) return JSON.stringify({ ok: false, error: '找不到目标端：' + target, online: all.map((d) => ({ label: d.label, clientId: d.clientId })) });
        const cmdId = 'cmd_' + Math.random().toString(36).slice(2, 10) + Date.now().toString(36);
        const command = { magic: CMD_MAGIC, version: 1, cmdId, target, tool, args: toolArgs, operatorOwner: authOwner, from: me.label, createdAt: Date.now(), expiresAt: Date.now() + 60000 };
        const remoteCmd = new Map();
        const reports = [];
        // 先发给远端（它们在各自轮询里执行）；本机在等待期间自己执行，最后统一汇总。
        for (const d of chosen) {
            if (d.clientId === me.clientId) continue;
            const cid = cmdId + '_' + keyOf(d.clientId);
            remoteCmd.set(d.clientId, cid);
            try { await uploadOperatorText(cmdName(d.clientId), JSON.stringify(Object.assign({}, command, { cmdId: cid, targetClientId: d.clientId }))); }
            catch (e) { reports.push({ label: d.label, clientId: d.clientId, ok: false, error: '下发失败：' + String((e && e.message) || e).slice(0, 100) }); }
        }
        const localChosen = chosen.some((d) => d.clientId === me.clientId);
        let localPromise = Promise.resolve(null);
        if (localChosen) {
            localPromise = (async () => {
                try {
                    const T = await import('./tools.js');
                    const r = await T.executeFunctionCall(tool, toolArgs, '', { role: 'main', conversationId: String(execOpts.conversationId || ''), __operatorAuthorizedBy: authOwner || 'local', __skipDeviceRoute: true });
                    const rt = text(r);
                    return { label: me.label, clientId: me.clientId, self: true, ok: true, result: rt.slice(0, 120000), chars: rt.length, digest: await hashText(rt) };
                } catch (e) { return { label: me.label, clientId: me.clientId, self: true, ok: false, error: String((e && e.message) || e).slice(0, 300) }; }
            })();
        }
        for (const d of chosen) {
            if (d.clientId === me.clientId) continue;
            const a = await waitAck(remoteCmd.get(d.clientId));
            if (a && a.clientId === d.clientId) reports.push({ label: d.label, clientId: d.clientId, ok: !!a.ok, result: a.result || '', chars: a.chars || 0, digest: a.digest || '', error: a.error || '' });
            else reports.push({ label: d.label, clientId: d.clientId, ok: false, error: '等待目标端回执超时（它可能不在线、页面隐藏或正在执行别的任务）' });
        }
        const local = await localPromise;
        if (local) reports.unshift(local);
        return JSON.stringify({ ok: reports.every((r) => r.ok), cmdId, target, tool, note: '每个目标端的结果都来自它自己的实际执行回执；失败/超时的端没有改成功。', reports }, null, 2);
    } finally {
        if (acquired) { try { await releaseOperatorRight(acquired); } catch { /* ignore */ } }
    }
}

/** 目标端轮询：只有当前服务器操作者签发的命令才执行，执行完整回执（摘要/长度/错误）。 */
export async function pollDeviceCommands(executor) {
    const me = operatorIdentity();
    let cmd = null;
    try { cmd = JSON.parse(await fetchOperatorText(cmdName(me.clientId) + '?_=' + Date.now())); } catch { cmd = null; }
    if (!cmd || cmd.magic !== CMD_MAGIC || cmd.version !== 1 || cmd.targetClientId !== me.clientId || !cmd.cmdId) return { ok: true, idle: true };
    if (processed.has(cmd.cmdId)) return { ok: true, duplicate: true, cmdId: cmd.cmdId };
    if (Date.now() > Number(cmd.expiresAt || 0)) { processed.add(cmd.cmdId); return { ok: false, expired: true, cmdId: cmd.cmdId }; }
    if (!isRemoteRoutableTool(String(cmd.tool))) return { ok: false, rejected: 'tool-not-allowed' };
    // 验证授权：服务器上的操作权仍属于发令者（或用本机自己正在持权直接下发 local 不需要队列）。
    let holder = null;
    try { holder = await import('./operator-right.js').then((m) => m.peekOperatorRight()); } catch { holder = null; }
    if (!cmd.operatorOwner || !holder || holder.released || holder.owner !== cmd.operatorOwner) return { ok: false, waiting: 'operator-not-current' };
    processed.add(cmd.cmdId);
    const ack = { magic: REPORT_MAGIC, version: 1, cmdId: cmd.cmdId, clientId: me.clientId, label: me.label, at: Date.now() };
    try {
        const ex = typeof executor === 'function' ? executor : async (c) => {
            const T = await import('./tools.js');
            return await T.executeFunctionCall(c.tool, c.args || {}, '', { role: 'main', __operatorAuthorizedBy: c.operatorOwner, __multiDevice: true, __skipDeviceRoute: true });
        };
        const r = await ex(cmd);
        const rt = text(r);
        Object.assign(ack, { ok: true, result: rt.slice(0, 120000), chars: rt.length, digest: await hashText(rt) });
    } catch (e) { Object.assign(ack, { ok: false, error: String((e && e.message) || e).slice(0, 300) }); }
    try { await uploadOperatorText(ackName(cmd.cmdId), JSON.stringify(ack)); } catch { /* 控制器会超时并如实报该端未确认 */ }
    try { globalThis.__ofaiMultiDeviceAcks = globalThis.__ofaiMultiDeviceAcks || []; globalThis.__ofaiMultiDeviceAcks.push(ack); if (globalThis.__ofaiMultiDeviceAcks.length > 30) shift(); } catch { /* ignore */ }
    return { ok: !!ack.ok, cmdId: cmd.cmdId, ack };
}
