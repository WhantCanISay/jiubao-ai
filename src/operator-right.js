/**
 * 账号级“本轮操作权”（可随每次任务在多台设备间流动）。
 *
 * 操作权不是固定主控：空闲时任何一端都能取得；持权者完成本次发送 / 工具 / 原生资料修改并
 * 确认保存后释放。下一轮另一台设备可以重新取得。其他端只读跟随，但它们可以让当前持权者停止。
 *
 * 服务器只提供原子覆盖的小文件，没有条件写。因此仍使用已实测的心跳租约：
 *   写自己的候选 → 等稳定窗 → 读回是自己 → 持续续约；读回别人且 beat 还在变 → 让位。
 * 与旧的“每会话发送抢答”不同，这把锁是账号级的，脚本/生成/工具/Native 写入共用同一把，
 * owner 每次取得都带唯一 tokenId（同页多次任务不会把旧持有人误认成自己）。
 */
import { getCtx, OFAI } from './state.js';
import { accountLocalKey } from './account-scope.js';
import { accountSyncEnabled } from '../sync/base.js';

export const OP_MAGIC = 'OFAI-OPERATOR-RIGHT';
export const OP_VERSION = 1;
export const OP_FILE = 'ofai-operator-right.json';
export const OP_STOP_FILE = 'ofai-operator-stop.json';
export const OP_ACK_FILE = 'ofai-operator-stop-ack.json';
export const OP_HEARTBEAT_MS = 250;
export const OP_SETTLE_MS = 700;
export const OP_STALE_MS = 2400;
// 在线判断：操作权心跳 250ms 一次，设备名册心跳约 3 秒一次。两者任一在窗口内更新
// 都算还在线；窗口要能容忍后台标签页/手机弱网抖几拍，但绝不能让崩溃设备的最后一份
// `released:false` 永久遮住其他端。12 秒约为 4 次名册心跳、48 次锁心跳。
export const OP_ONLINE_MS = 12000;
export const OP_PRESENCE_PREFIX = 'ofai-device-presence-';
export const OP_DIRECTORY_FILE = 'ofai-device-directory.json';

const sleep = (ms) => new Promise((r) => setTimeout(r, Math.max(0, Number(ms) || 0)));
const RT = { held: null, heldEpochSeq: 0, acq: 0, yields: 0, writes: 0, errors: 0, releases: 0, stopsRequested: 0, stopsHandled: 0 };

function headers() {
    try {
        const ctx = getCtx();
        if (ctx && typeof ctx.getRequestHeaders === 'function') return ctx.getRequestHeaders();
    } catch { /* ignore */ }
    return { 'Content-Type': 'application/json' };
}
export async function uploadOperatorText(name, text) {
    const body = JSON.stringify({ name, data: btoa(unescape(encodeURIComponent(String(text == null ? '' : text)))) });
    const res = await fetch('api/files/upload', { method: 'POST', headers: headers(), body });
    if (!res.ok) throw new Error('operator upload HTTP ' + res.status);
    return res.json().catch(() => ({}));
}
export async function fetchOperatorText(name) {
    try {
        const rawName = String(name || '');
        const qi = rawName.indexOf('?');
        const baseName = qi >= 0 ? rawName.slice(0, qi) : rawName;
        const query = qi >= 0 ? rawName.slice(qi) : '';
        for (const p of ['/user/files/' + encodeURIComponent(baseName) + query, '/files/' + encodeURIComponent(baseName) + query]) {
            const res = await fetch(p, { method: 'GET', headers: headers(), cache: 'no-store' });
            if (res.ok) return await res.text();
        }
    } catch { /* ignore */ }
    return '';
}
function withTimeout(p, ms, label) {
    return Promise.race([
        Promise.resolve(p),
        new Promise((_, reject) => setTimeout(() => reject(new Error(label + ' timeout ' + ms + 'ms')), ms)),
    ]);
}
export function operatorIdentity() {
    let deviceId = '';
    try { deviceId = String(localStorage.getItem(accountLocalKey('ofai_client_id')) || ''); } catch { /* ignore */ }
    try { if (typeof location !== 'undefined' && location.origin) deviceId += '@' + location.origin; } catch { /* ignore */ }
    if (!deviceId) deviceId = 'dev_unknown';
    if (!operatorIdentity._cli) operatorIdentity._cli = 'cli_' + Math.random().toString(36).slice(2, 10) + Date.now().toString(36);
    let label = '';
    try { label = String(localStorage.getItem(accountLocalKey('ofai_device_label')) || ''); } catch { /* ignore */ }
    if (!label) {
        // 稳定的小名：只给用户/AI 辨认用，不参与胜负判定，不冒充硬件序列号。
        label = '端-' + Math.random().toString(36).slice(2, 6).toUpperCase();
        try { localStorage.setItem(accountLocalKey('ofai_device_label'), label); } catch { /* ignore */ }
    }
    return { deviceId, clientId: operatorIdentity._cli, label };
}
function parseOwner(owner) {
    const s = String(owner || '');
    const parts = s.split('|');
    if (parts.length >= 3) return { deviceId: parts[0], clientId: parts[1], tokenId: parts[2] };
    return { deviceId: '', clientId: '', tokenId: '' };
}
export function parseOperatorToken(text) {
    let o = null;
    try { o = JSON.parse(String(text || '')); } catch { return null; }
    if (!o || o.magic !== OP_MAGIC || Number(o.version) !== OP_VERSION || !o.owner) return null;
    if (String(o.owner).split('|').length < 3) return null;
    const who = parseOwner(o.owner);
    return {
        owner: String(o.owner), clientId: who.clientId, tokenId: who.tokenId, beat: Number(o.beat) || 0, released: o.released === true,
        reason: String(o.reason || ''), conversationId: String(o.conversationId || ''),
        label: String(o.label || ''), deviceId: String(o.deviceId || ''), startedAt: Number(o.startedAt) || 0,
        at: Number(o.at) || 0,
    };
}
export function operatorTokenPayload(tok, released) {
    return JSON.stringify({
        magic: OP_MAGIC, version: OP_VERSION, owner: tok.owner, beat: ++tok.beat, released: released === true,
        reason: tok.reason || '', conversationId: tok.conversationId || '', label: tok.label || '',
        deviceId: tok.deviceId || '', tokenId: tok.tokenId || '', startedAt: tok.startedAt || 0, at: Date.now(),
    });
}
export function operatorPresenceName(clientId) {
    const key = String(clientId || '').replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 40);
    return OP_PRESENCE_PREFIX + key + '.json';
}
/** 读某端自己的在线心跳文件（每端只写自己的文件，不依赖可能并合丢拍的目录）。 */
export async function readOperatorPresence(clientId) {
    try {
        const raw = await withTimeout(fetchOperatorText(operatorPresenceName(clientId) + '?_=' + Date.now()), 1300, 'operator-presence-read');
        const o = raw ? JSON.parse(raw) : null;
        if (!o || o.magic !== OP_MAGIC + '-PRESENCE' || String(o.clientId || '') !== String(clientId || '')) return null;
        return { ...o, at: Number(o.at) || 0 };
    } catch { return null; }
}
/**
 * 操作者是否仍在操作：先看它自己的锁心跳时间，再看设备在线名册心跳。
 * 两者都过期 = 已下线/页面冻结，上层只读屏蔽应立刻解除，不能等它写 released。
 */
export async function isOperatorHolderOnline(tok, now = Date.now(), maxAgeMs = OP_ONLINE_MS) {
    if (!tok || tok.released) return false;
    const limit = Math.max(1000, Number(maxAgeMs) || OP_ONLINE_MS);
    if (tok.at > 0 && now - tok.at <= limit) return true;
    const p = await readOperatorPresence(tok.clientId);
    return !!(p && p.at > 0 && now - p.at <= limit);
}
async function writeToken(tok, released) {
    return await withTimeout(uploadOperatorText(OP_FILE, operatorTokenPayload(tok, released)), 1600, 'operator-write');
}
async function readToken() {
    try { return parseOperatorToken(await withTimeout(fetchOperatorText(OP_FILE + '?_=' + Date.now()), 1500, 'operator-read')); }
    catch { return null; }
}
export function currentOperatorToken() {
    const t = RT.held;
    return t && !t.released ? t : null;
}
export function hasOperatorRight() { return !!currentOperatorToken(); }
export function operatorStats() {
    const t = currentOperatorToken();
    return {
        held: !!t, owner: t ? t.owner : '', reason: t ? t.reason : '', conversationId: t ? t.conversationId : '',
        acquiredAt: t ? t.acquiredAt : 0, beats: t ? t.beat : 0, writes: RT.writes, errors: RT.errors,
        acquired: RT.acq, yields: RT.yields, releases: RT.releases, stopsRequested: RT.stopsRequested, stopsHandled: RT.stopsHandled,
        stoppedByRemote: t ? !!t.stoppedByRemote : false,
    };
}
export function resetOperatorStateForTest() {
    RT.acq = 0; RT.yields = 0; RT.writes = 0; RT.errors = 0; RT.releases = 0; RT.stopsRequested = 0; RT.stopsHandled = 0;
}
function note(o) {
    try {
        const g = globalThis.__ofaiOperator || (globalThis.__ofaiOperator = { events: [] });
        (g.events || (g.events = [])).push(Object.assign({ at: Date.now() }, o));
        if (g.events.length > 160) g.events.splice(0, g.events.length - 160);
    } catch { /* ignore */ }
}
async function writeStopAck(token, req, ok) {
    try {
        await withTimeout(uploadOperatorText(OP_ACK_FILE, JSON.stringify({
            magic: OP_MAGIC + '-STOP-ACK', version: 1, requestId: req.requestId || '', targetOwner: token.owner,
            handledAt: Date.now(), by: token.label || token.owner, ok: ok !== false,
        })), 1400, 'operator-stop-ack');
    } catch { /* requester can still see holder released */ }
}
async function handleRemoteStop(token, req) {
    if (!req || req.targetOwner !== token.owner || token.stoppedByRemote) return;
    token.stoppedByRemote = true;
    RT.stopsHandled += 1;
    note({ ev: 'remote-stop-received', owner: token.owner, reason: token.reason, requestId: req.requestId || '', requester: req.requester || '' });
    let ok = true;
    try {
        if (typeof token.onStop === 'function') await token.onStop(req);
        else if (token.conversationId) {
            const G = await import('./generate.js');
            if (typeof G.stopGenerationForSync === 'function') G.stopGenerationForSync(token.conversationId, 'remote-stop');
        } else if (token.abort) token.abort.abort('remote-stop');
    } catch (e) { ok = false; note({ ev: 'remote-stop-handler-error', err: String((e && e.message) || e).slice(0, 120) }); }
    await writeStopAck(token, req, ok);
}
async function checkStop(token) {
    try {
        const raw = await withTimeout(fetchOperatorText(OP_STOP_FILE + '?_=' + Date.now()), 1200, 'operator-stop-read');
        if (!raw) return;
        let req = null; try { req = JSON.parse(raw); } catch { return; }
        if (!req || req.magic !== OP_MAGIC + '-STOP') return;
        if (req.targetOwner !== token.owner) return;
        if (token.lastStopReq === req.requestId) return;
        token.lastStopReq = req.requestId || '';
        await handleRemoteStop(token, req);
    } catch { /* 下一拍 */ }
}
function startHeartbeat(token, epoch) {
    const tick = async () => {
        token.timer = 0;
        if (token.stopped || RT.held !== token || token.epoch !== epoch) return;
        if (Date.now() - token.acquiredAt > 2 * 60 * 60 * 1000) { token.stopped = true; return; }
        if (!token.keepAlive && Date.now() - token.acquiredAt > 5000) {
            let live = true;
            try { live = !!OFAI.isGenerating || !!currentOperatorToken(); } catch { live = true; }
            if (!live) { token.stopped = true; return; }
        }
        token.inflight = true;
        try {
            await writeToken(token, false);
            token.lastBeatAt = Date.now();
            RT.writes += 1;
            await checkStop(token);
        } catch (e) {
            RT.errors += 1; token.lastErr = String((e && e.message) || e);
        } finally {
            token.inflight = false;
            if (!token.stopped && RT.held === token && token.epoch === epoch) token.timer = setTimeout(tick, OP_HEARTBEAT_MS);
        }
    };
    token.timer = setTimeout(tick, OP_HEARTBEAT_MS);
}

/**
 * 申请本轮账号操作权。返回 granted=true 才允许修改；busy/unknown 都不许写。
 * 已经在本页面持有操作权时直接复用（例如生成中的工具/确认应用），不会把自己的锁抢掉。
 */
export async function acquireOperatorRight(opts = {}) {
    const held = currentOperatorToken();
    if (held && opts.reuse !== false) return { ok: true, granted: true, reused: true, token: held, owner: held.owner, outcome: 'reused-local' };
    if (!opts.force && !accountSyncEnabled()) return { ok: true, granted: true, bypass: true, token: null, owner: '', outcome: 'sync-off' };
    if (globalThis.__ofaiOperatorAlwaysWin === true) {
        return { ok: true, granted: true, bypass: true, token: null, owner: '', outcome: 'test-bypass' };
    }
    const id = opts.identity || operatorIdentity();
    const t0 = Date.now();
    const timeoutMs = Math.max(1500, Number(opts.timeoutMs) || 9000);
    const deadline = t0 + timeoutMs;
    const tokenId = 'op_' + Math.random().toString(36).slice(2, 10) + Date.now().toString(36);
    const token = {
        owner: id.deviceId + '|' + id.clientId + '|' + tokenId, tokenId, deviceId: id.deviceId, clientId: id.clientId,
        label: id.label || '', reason: String(opts.reason || 'operation'), conversationId: String(opts.conversationId || ''),
        keepAlive: opts.keepAlive === true, onStop: typeof opts.onStop === 'function' ? opts.onStop : null,
        abort: new AbortController(), startedAt: Date.now(), acquiredAt: 0, beat: 0, stopped: true, released: false,
        inflight: false, timer: 0, epoch: 0, lastBeatAt: 0, lastErr: '', stoppedByRemote: false, lastStopReq: '',
    };
    let deniedOutcome = 'operator-timeout', deniedWinner = '';
    try {
        for (let attempt = 0; attempt < 8 && Date.now() < deadline; attempt += 1) {
            await writeToken(token, false);
            await sleep(Math.min(OP_SETTLE_MS, Math.max(0, deadline - Date.now())));
            const cur = await readToken();
            if (!cur) { deniedOutcome = 'operator-no-evidence'; break; }
            if (cur.owner === token.owner) {
                // 拿到：登记并持续续约
                RT.held = token; token.stopped = false; token.acquiredAt = Date.now(); RT.heldEpochSeq += 1; token.epoch = RT.heldEpochSeq;
                const epoch = token.epoch;
                RT.acq += 1;
                startHeartbeat(token, epoch);
                note({ ev: 'acquired', owner: token.owner, label: token.label, reason: token.reason, ms: Date.now() - t0 });
                return { ok: true, granted: true, token, owner: token.owner, outcome: 'operator-acquired', ms: Date.now() - t0 };
            }
            if (cur.released) { deniedOutcome = 'takeover-released'; continue; }
            let last = cur, changed = false, stale = false;
            const w0 = Date.now();
            while (Date.now() < deadline) {
                await sleep(150);
                const rr = await readToken();
                if (!rr) continue;
                if (rr.owner === token.owner) { changed = false; stale = true; break; }
                if (rr.released) { stale = true; break; }
                if (rr.owner !== last.owner || rr.beat !== last.beat) { changed = true; last = rr; break; }
                if (Date.now() - w0 >= OP_STALE_MS) { stale = true; break; }
            }
            if (changed) { deniedOutcome = 'yield-operator-active'; deniedWinner = last.owner; break; }
            if (stale) { deniedOutcome = 'takeover-stale'; continue; }
            deniedOutcome = 'yield-operator-busy'; deniedWinner = last.owner; break;
        }
    } catch (e) { deniedOutcome = 'operator-error:' + String((e && e.message) || e).slice(0, 100); }
    RT.yields += 1;
    note({ ev: 'denied', owner: token.owner, outcome: deniedOutcome, winner: deniedWinner, ms: Date.now() - t0 });
    return { ok: false, granted: false, token: null, owner: token.owner, holder: deniedWinner, outcome: deniedOutcome, ms: Date.now() - t0 };
}

/** 释放本轮操作权。下一轮任何设备都能重新取得。 */
export async function releaseOperatorRight(tokenArg) {
    const token = tokenArg || RT.held;
    if (!token || token.released) return false;
    if (RT.held === token) RT.held = null;
    token.stopped = true;
    if (token.timer) { try { clearTimeout(token.timer); } catch { /* ignore */ } token.timer = 0; }
    const w0 = Date.now();
    while (token.inflight && Date.now() - w0 < 600) await sleep(25);
    token.released = true;
    try {
        await writeToken(token, true);
        RT.releases += 1;
        note({ ev: 'released', owner: token.owner, reason: token.reason });
        return true;
    } catch (e) { note({ ev: 'release-error', owner: token.owner, err: String((e && e.message) || e).slice(0, 100) }); return false; }
}

/** 观察当前操作者（只读）。 */
export async function peekOperatorRight() { return await readToken(); }

/** 任意一端请求当前操作者停止；只对当前这把唯一 token 生效，不会误伤下一轮。 */
export async function requestRemoteStop(extra = {}) {
    const cur = await readToken();
    if (!cur || cur.released) return { ok: false, active: false, reason: 'no-holder' };
    const id = operatorIdentity();
    const requestId = 'stop_' + Math.random().toString(36).slice(2, 10) + Date.now().toString(36);
    const payload = JSON.stringify({
        magic: OP_MAGIC + '-STOP', version: 1, requestId, targetOwner: cur.owner,
        requester: id.deviceId + '|' + id.clientId, requesterLabel: id.label, at: Date.now(),
        conversationId: String(extra.conversationId || cur.conversationId || ''),
    });
    try {
        await withTimeout(uploadOperatorText(OP_STOP_FILE, payload), 1500, 'operator-stop-write');
        RT.stopsRequested += 1;
        note({ ev: 'remote-stop-requested', target: cur.owner, requestId, requester: id.label });
        return { ok: true, active: true, targetOwner: cur.owner, holderLabel: cur.label, requestId };
    } catch (e) { return { ok: false, active: true, error: String((e && e.message) || e).slice(0, 100) }; }
}
export async function readStopAck(requestId) {
    try {
        const o = JSON.parse(await fetchOperatorText(OP_ACK_FILE + '?_=' + Date.now()));
        return o && o.requestId === String(requestId || '') ? o : null;
    } catch { return null; }
}

/** 在线设备名册：每端写自己的心跳小文件（仅用于“哪端在线/来源是谁”，不参与锁胜负）。 */
export async function publishPresence(extra = {}) {
    const id = operatorIdentity();
    let current = null; try { current = OFAI.currentConversationId || ''; } catch { /* ignore */ }
    const key = String(id.clientId).replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 40);
    const name = operatorPresenceName(id.clientId);
    const rec = {
        magic: OP_MAGIC + '-PRESENCE', version: 1, deviceId: id.deviceId, clientId: id.clientId, label: id.label,
        at: Date.now(), conversationId: String(extra.conversationId || current || ''),
        workspaceId: String(extra.workspaceId || OFAI.currentWorkspaceId || ''), operator: hasOperatorRight(),
    };
    const payload = JSON.stringify(rec);
    try {
        await withTimeout(uploadOperatorText(name, payload), 1300, 'presence-write');
        // 名册只是方便 AI 知道“有哪些端”，不参与锁胜负；并合写可能丢一拍，下一拍会补回。
        let dir = null;
        try { dir = JSON.parse(await fetchOperatorText(OP_DIRECTORY_FILE + '?_=' + Date.now())); } catch { dir = null; }
        if (!dir || dir.magic !== OP_MAGIC + '-DIR' || !dir.entries || typeof dir.entries !== 'object') dir = { magic: OP_MAGIC + '-DIR', version: 1, entries: {} };
        dir.entries[id.clientId] = rec;
        const cutoff = Date.now() - 10 * 60 * 1000;
        for (const [k, v] of Object.entries(dir.entries)) { if (!v || Number(v.at) < cutoff || k !== id.clientId && Number(v.at) < Date.now() - 30000) delete dir.entries[k]; }
        dir.at = Date.now();
        try { await withTimeout(uploadOperatorText(OP_DIRECTORY_FILE, JSON.stringify(dir)), 1300, 'presence-dir-write'); } catch { /* 自己仍在线，下一拍再报 */ }
        return { ok: true, name, label: id.label };
    }
    catch (e) { return { ok: false, error: String((e && e.message) || e).slice(0, 100) }; }
}
export async function listKnownDevices(maxAgeMs = 30000) {
    const now = Date.now(), out = [];
    let dir = null;
    try { dir = JSON.parse(await fetchOperatorText(OP_DIRECTORY_FILE + '?_=' + now)); } catch { dir = null; }
    if (dir && dir.magic === OP_MAGIC + '-DIR' && dir.entries) {
        for (const [k, v] of Object.entries(dir.entries)) {
            if (!v || typeof v !== 'object') continue;
            if (now - Number(v.at || 0) > Math.max(1000, Number(maxAgeMs) || 30000)) continue;
            out.push({ clientId: String(v.clientId || k), deviceId: String(v.deviceId || ''), label: String(v.label || ''), lastSeenAt: Number(v.at) || 0, online: true, conversationId: String(v.conversationId || ''), workspaceId: String(v.workspaceId || ''), operator: v.operator === true });
        }
    }
    const me = operatorIdentity();
    if (!out.some((x) => x.clientId === me.clientId)) out.push({ clientId: me.clientId, deviceId: me.deviceId, label: me.label, lastSeenAt: now, online: true, conversationId: String(OFAI.currentConversationId || ''), workspaceId: String(OFAI.currentWorkspaceId || ''), operator: hasOperatorRight(), self: true });
    const held = currentOperatorToken();
    const cur = held ? { owner: held.owner, label: held.label, reason: held.reason, conversationId: held.conversationId } : (await peekOperatorRight());
    return { at: now, self: { clientId: me.clientId, deviceId: me.deviceId, label: me.label }, operator: cur ? { owner: cur.owner, label: cur.label || '', reason: cur.reason || '', conversationId: cur.conversationId || '', active: !cur.released } : null, devices: out };
}
export { RT as OPERATOR_RUNTIME };
