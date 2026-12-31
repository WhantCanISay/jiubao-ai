import { bytesToBase64, base64ToBytes, sha256Hex } from './base64.js';

/**
 * 把工作区记录里的文件字节做成交付给撤销栈也能存住的纯数据快照。
 * Blob 本身不是 JSON 数据，放进撤销栈后经会话存盘会变成空对象；base64 才能跨存盘保留。
 */
export async function snapshotBinaryFile(rec) {
    if (!rec || !rec.blob || typeof rec.blob.arrayBuffer !== 'function') return null;
    const bytes = new Uint8Array(await rec.blob.arrayBuffer());
    return {
        version: 1,
        mime: String(rec.mime || rec.blob.type || 'application/octet-stream'),
        size: bytes.byteLength,
        base64: bytesToBase64(bytes),
        sha256: await sha256Hex(bytes),
    };
}

function decodeSnapshot(snapshot) {
    if (!snapshot || typeof snapshot !== 'object' || snapshot.version !== 1
        || typeof snapshot.base64 !== 'string' || !Number.isInteger(snapshot.size) || snapshot.size < 0) {
        throw new Error('撤销记录里的二进制快照格式无效。');
    }
    let bytes;
    try {
        bytes = base64ToBytes(snapshot.base64);
    } catch {
        throw new Error('撤销记录里的二进制快照无法解码，未写入文件。');
    }
    if (bytes.byteLength !== snapshot.size) {
        throw new Error('撤销记录里的二进制快照长度校验失败，未写入文件。');
    }
    return bytes;
}

/** 写入前先解码并核对完整性与摘要；损坏的快照不能变成零字节文件写回去。 */
export async function blobFromFileSnapshot(snapshot) {
    const bytes = decodeSnapshot(snapshot);
    if (snapshot.sha256) {
        const actual = await sha256Hex(bytes);
        // 有 Web Crypto 时核对快照摘要；没有时不把「算不了」误判为文件损坏。
        // 写回后的 verifyFileSnapshot 仍会逐字节核对，旧环境或非安全上下文也能撤销。
        if (actual && actual !== snapshot.sha256) {
            throw new Error('撤销记录里的二进制快照摘要校验失败，未写入文件。');
        }
    }
    if (typeof Blob !== 'function') throw new Error('当前环境无法创建 Blob，不能恢复二进制文件。');
    return new Blob([bytes], { type: String(snapshot.mime || 'application/octet-stream') });
}

/** 写完回读一遍，确认实际留下的大小和摘要就是删除前的文件，而不是“调用没报错”。 */
export async function verifyFileSnapshot(blob, snapshot) {
    if (!blob || typeof blob.arrayBuffer !== 'function') throw new Error('恢复后读不到文件字节。');
    const bytes = new Uint8Array(await blob.arrayBuffer());
    if (bytes.byteLength !== snapshot.size) {
        throw new Error('恢复后的文件大小与删除前不一致（期望 ' + snapshot.size + ' 字节，实际 ' + bytes.byteLength + ' 字节）。');
    }
    if (snapshot.sha256) {
        const actual = await sha256Hex(bytes);
        if (actual) {
            if (actual !== snapshot.sha256) throw new Error('恢复后的文件摘要与删除前不一致。');
            return;
        }
    }
    const original = decodeSnapshot(snapshot);
    for (let i = 0; i < original.length; i++) {
        if (original[i] !== bytes[i]) throw new Error('恢复后的文件字节与删除前不一致。');
    }
}
