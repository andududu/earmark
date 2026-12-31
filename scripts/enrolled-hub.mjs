import { isIP } from 'node:net';
export function enrolledHub(config) {
    const base = config.role === 'hub'
        ? `http://127.0.0.1:${config.hub?.port || 4747}`
        : String(config.hub?.url ?? '').replace(/\/+$/, '');
    let url;
    try {
        url = new URL(base);
    }
    catch {
        throw new Error('Unsafe enrolled hub origin');
    }
    const loopback = url.hostname === 'localhost' || url.hostname === '[::1]' || (isIP(url.hostname) === 4 && url.hostname.startsWith('127.'));
    if (url.username || url.password || url.search || url.hash || url.pathname !== '/' ||
        !(url.protocol === 'https:' || (url.protocol === 'http:' && loopback))) {
        throw new Error('Unsafe enrolled hub origin');
    }
    return url.origin;
}
