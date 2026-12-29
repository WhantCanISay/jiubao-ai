import { SECRET_KEY_RE } from './util.js';

/** 工作区权限真源。library path：ws/.ofai/settings.json */
export const WS_POLICY_PATH = '.ofai/settings.json';

export const DEFAULT_WS_POLICY = {
    strictSandbox: true,
    pageAccess: false,
    otherExtensions: false,
    aiCanEditPolicy: false,
    allowNativeScripts: false,
    allowGlobals: [],
};

const POLICY_COMMENT = '以下权限仅适用于当前工作区，切换工作区后会读取该工作区的设置。strictSandbox 和 pageAccess 控制 JavaScript 的隔离/页面上下文以及 render：严格沙盒开启时不能访问父页面；只有用户主动放开后才可访问页面。otherExtensions 控制 inspect_env/inspect_ui/extensions/ 是否公开其他扩展的信息。aiCanEditPolicy 控制 AI 是否可编辑本文件，默认 false：此时 AI 仅能读取，不能通过声明式文件工具或运行时写回修改本文件。allowNativeScripts 控制 AI 能否通过 run_script 调用 Python、bash 和 Linux 虚拟机，默认 false；这些运行时不是页面 iframe，开启后可在浏览器内计算并读写当前工作区普通文件，联网能力也随运行时开放。allowGlobals 为可选项，可填页面全局变量名，供脚本通过 globals.<名字> 访问；仅在严格沙盒关闭时有效，默认不开放，无需填写。脚本不读写密钥值；专用工具仅获取密钥名称，值由用户填写。默认采用最小权限：strictSandbox 为 true，pageAccess、otherExtensions、aiCanEditPolicy 和 allowNativeScripts 均关闭，allowGlobals 不开放。用户可在本文件或设置中按需调整。';

let cachedWsId = '';
let cachedPolicy = clonePolicy(DEFAULT_WS_POLICY);

function clonePolicy(src) {
    const a = src && typeof src === 'object' ? src : {};
    const allow = Array.isArray(a.allowGlobals)
        ? a.allowGlobals.map((x) => String(x || '').trim()).filter((x) => x && !SECRET_KEY_RE.test(x))
        : [];
    return {
        strictSandbox: a.strictSandbox == null ? DEFAULT_WS_POLICY.strictSandbox : !!a.strictSandbox,
        pageAccess: a.pageAccess == null ? DEFAULT_WS_POLICY.pageAccess : !!a.pageAccess,
        otherExtensions: a.otherExtensions == null ? DEFAULT_WS_POLICY.otherExtensions : !!a.otherExtensions,
        aiCanEditPolicy: a.aiCanEditPolicy == null ? DEFAULT_WS_POLICY.aiCanEditPolicy : !!a.aiCanEditPolicy,
        allowNativeScripts: a.allowNativeScripts == null ? DEFAULT_WS_POLICY.allowNativeScripts : !!a.allowNativeScripts,
        allowGlobals: allow,
    };
}

export function templateWsPolicy(extra) {
    return clonePolicy({ ...DEFAULT_WS_POLICY, ...(extra && typeof extra === 'object' ? extra : {}) });
}

export function mergeWsPolicy(raw, template) {
    return clonePolicy({ ...templateWsPolicy(template), ...(raw && typeof raw === 'object' ? raw : {}) });
}

export function formatWsPolicyFile(policy) {
    const p = clonePolicy(policy);
    return JSON.stringify({
        _comment: POLICY_COMMENT,
        strictSandbox: p.strictSandbox,
        pageAccess: p.pageAccess,
        otherExtensions: p.otherExtensions,
        aiCanEditPolicy: p.aiCanEditPolicy,
        allowNativeScripts: p.allowNativeScripts,
        allowGlobals: p.allowGlobals,
    }, null, 2);
}

export function applyWsPolicyObject(raw, wsId, template) {
    cachedPolicy = mergeWsPolicy(raw, template);
    cachedWsId = wsId || '';
    return cachedPolicy;
}

export function resetWsPolicyToTemplate(wsId, template) {
    cachedPolicy = templateWsPolicy(template);
    cachedWsId = wsId || '';
    return cachedPolicy;
}

export function getWsPolicy() {
    return cachedPolicy;
}

export function currentWsPolicyId() {
    return cachedWsId;
}

export function isStrictSandbox() {
    return !!cachedPolicy.strictSandbox;
}

export function canPageAccess() {
    return !cachedPolicy.strictSandbox && cachedPolicy.pageAccess !== false;
}

export function canSeeOtherExtensions() {
    return cachedPolicy.otherExtensions !== false;
}

/**
 * AI 能不能改这份权限文件本身。默认不能：否则它可以自己把 strictSandbox 关掉、
 * 把 pageAccess 打开，等于自己给自己放权。只有用户能在设置面板里打开。
 * 注意这不是「能力开关」而是「写权限文件的许可」，读永远允许。
 */
export function canAiEditPolicy() {
    return cachedPolicy.aiCanEditPolicy === true;
}

/**
 * AI 能否通过 run_script 调用 Python / bash / Linux 虚拟机。
 * 这是每工作区的显式许可，默认关闭；只放行 JavaScript 隔离沙盒不需要它。
 * 它不是同源 iframe 沙盒：运行时可计算并读写已挂载的工作区，因此必须由用户开启。
 */
export function canUseNativeScripts() {
    return cachedPolicy.allowNativeScripts === true;
}

export function allowedGlobals() {
    return Array.isArray(cachedPolicy.allowGlobals) ? cachedPolicy.allowGlobals.slice() : [];
}

export function describeWsPolicy() {
    const p = cachedPolicy;
    return {
        path: 'ws/' + WS_POLICY_PATH,
        workspaceId: cachedWsId || '',
        strictSandbox: p.strictSandbox,
        pageAccess: p.pageAccess,
        otherExtensions: p.otherExtensions,
        aiCanEditPolicy: p.aiCanEditPolicy,
        allowNativeScripts: p.allowNativeScripts,
        allowGlobals: p.allowGlobals,
        nativeScripts: p.allowNativeScripts ? 'enabled' : 'disabled',
        runScript: (p.strictSandbox || p.pageAccess === false)
            ? 'isolated-iframe'
            : 'page-context',
        render: p.strictSandbox ? 'sandboxed-iframe' : 'unsandboxed-same-origin',
    };
}
