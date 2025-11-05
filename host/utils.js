export function formatBytes(bytes, decimals = 2) {
    if (bytes === 0) return '0 Bytes';
    const k = 1024;
    const dm = decimals < 0 ? 0 : decimals;
    const sizes = ['Bytes', 'KB', 'MB', 'GB', 'TB'];
    const i = Math.floor(Math.log(bytes) / Math.log(k));
    return parseFloat((bytes / Math.pow(k, i)).toFixed(dm)) + ' ' + sizes[i];
}

export function calculateObjectSize(obj) {
    if (obj === null || obj === undefined) {
        return 0;
    }
    const str = JSON.stringify(obj);
    // Note: This is an approximation. Actual storage size might differ slightly
    // due to encoding, but it's very close for UTF-8 which is what TextEncoder uses.
    return new TextEncoder().encode(str).length;
}