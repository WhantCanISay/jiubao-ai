// 二进制与文本格式之间转换的共用小工具。
//
// 不要用 String.fromCharCode(...bytes)：展开几 MB 的 TypedArray 会把参数压到调用栈上，
// 大附件导出会直接 RangeError。这里按固定大小切片，每次只展开一小段。

const BINARY_CHUNK = 0x8000;

export function bytesToBase64(bytes) {
    const view = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
    let binary = '';
    for (let i = 0; i < view.length; i += BINARY_CHUNK) {
        binary += String.fromCharCode.apply(null, view.subarray(i, i + BINARY_CHUNK));
    }
    return btoa(binary);
}

export async function blobToBase64(blob) {
    if (!blob || typeof blob.arrayBuffer !== 'function') throw new TypeError('需要可读取字节的 Blob。');
    return bytesToBase64(new Uint8Array(await blob.arrayBuffer()));
}

export function base64ToBytes(text) {
    if (typeof text !== 'string') throw new TypeError('二进制快照的 base64 必须是字符串。');
    const binary = atob(text);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
    return bytes;
}

/** 有 Web Crypto 时返回 SHA-256 十六进制串；没有就返回空串，由调用方保留字节比对路径。 */
export async function sha256Hex(bytes) {
    try {
        if (!globalThis.crypto?.subtle) return '';
        const digest = await globalThis.crypto.subtle.digest('SHA-256', bytes);
        return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
    } catch {
        return '';
    }
}
