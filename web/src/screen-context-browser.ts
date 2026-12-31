import { ScreenFault, SCREEN_WIDTH, SCREEN_HEIGHT, type ScreenEnvironment, type ScreenProof, type ScreenCapture, type ScreenStream, type ScreenOcr, type ScreenPolicy } from './screen-context';
const ROOT = '/ocr/tesseract-6.0.1', BASE = '/api/v1/ledger/resident/voice/speech/screen';
export function localScreenOcr(signal: AbortSignal): Promise<ScreenOcr> {
    if (signal.aborted)
        return Promise.reject(Error('OCR stopped'));
    const worker = new Worker(`${ROOT}/worker.min.js`);
    let next = 0, closed = false;
    let pending: {
        id: string;
        resolve: (v: any) => void;
        reject: (e: Error) => void;
    } | null = null;
    const terminate = () => { if (closed)
        return; closed = true; worker.terminate(); signal.removeEventListener('abort', terminate); const p = pending; pending = null; p?.reject(Error('OCR stopped')); };
    signal.addEventListener('abort', terminate, { once: true });
    if (signal.aborted)
        terminate();
    worker.onmessage = event => { const r = event.data; if (!pending || r?.jobId !== pending.id)
        return; if (r.status === 'resolve') {
        const p = pending;
        pending = null;
        p.resolve(r.data);
    }
    else if (r.status === 'reject') {
        const p = pending;
        pending = null;
        p.reject(Error('Local OCR failed'));
        terminate();
    } };
    worker.onerror = () => { terminate(); };
    const job = (action: string, payload: unknown, transfer: Transferable[] = []): Promise<any> => {
        if (closed)
            return Promise.reject(Error('OCR stopped'));
        if (pending)
            return Promise.reject(Error('OCR busy'));
        return new Promise((resolve, reject) => { const id = 'screen-' + (++next); pending = { id, resolve, reject }; worker.postMessage({ workerId: 'local-screen', jobId: id, action, payload }, transfer); });
    };
    const timeout = window.setTimeout(terminate, 20000);
    return (async () => {
        try {
            const corePath = new URL(ROOT + '/', location.origin).href, langPath = new URL(ROOT, location.origin).href;
            await job('load', { options: { lstmOnly: true, corePath, logging: false } });
            await job('loadLanguage', { langs: 'eng', options: { langPath, gzip: true, cacheMethod: 'none', lstmOnly: true } });
            await job('initialize', { langs: 'eng', oem: 1, config: {} });
            await job('setParameters', { params: { tessedit_pageseg_mode: '6' } });
            window.clearTimeout(timeout);
            return { terminate, recognize: async (image: Uint8Array) => {
                    const timer = window.setTimeout(terminate, 12000);
                    try {
                        const r = await job('recognize', { image, options: {}, output: { text: true, blocks: false, hocr: false, tsv: false, box: false, unlv: false, osd: false } }, [image.buffer as ArrayBuffer]);
                        return typeof r?.text === 'string' ? r.text : '';
                    }
                    finally {
                        window.clearTimeout(timer);
                    }
                } };
        }
        catch {
            terminate();
            throw Error('Local OCR unavailable');
        }
        finally {
            window.clearTimeout(timeout);
        }
    })();
}
async function captureDisplay(stream: ScreenStream, signal: AbortSignal): Promise<ScreenCapture> {
    const video = document.createElement('video'), canvas = document.createElement('canvas');
    video.muted = true;
    video.playsInline = true;
    video.srcObject = stream as MediaStream;
    const close = () => { video.pause(); video.srcObject = null; canvas.width = canvas.height = 0; signal.removeEventListener('abort', close); };
    signal.addEventListener('abort', close, { once: true });
    if (signal.aborted) {
        close();
        throw Error('Stopped');
    }
    try {
        await video.play();
    }
    catch {
        close();
        throw Error('Display unavailable');
    }
    return { close, snapshot: async () => {
            if (signal.aborted || !video.videoWidth || !video.videoHeight || video.readyState < 2)
                throw Error('No current frame');
            const scale = Math.min(1, SCREEN_WIDTH / video.videoWidth, SCREEN_HEIGHT / video.videoHeight);
            canvas.width = Math.max(1, Math.floor(video.videoWidth * scale));
            canvas.height = Math.max(1, Math.floor(video.videoHeight * scale));
            canvas.getContext('2d', { alpha: false })!.drawImage(video, 0, 0, canvas.width, canvas.height);
            const blob = await new Promise<Blob>((resolve, reject) => canvas.toBlob(b => b ? resolve(b) : reject(Error('No frame')), 'image/png'));
            if (signal.aborted)
                throw Error('Stopped');
            if (blob.size > 5 * 1024 * 1024)
                throw Error('Frame too large');
            return new Uint8Array(await blob.arrayBuffer());
        } };
}
async function request(proof: ScreenProof, method: 'GET' | 'PUT' | 'POST', text?: string, capturedAt?: number, signal?: AbortSignal, epoch?: number) {
    const suffix = method === 'GET' ? '?' + new URLSearchParams({ clientInstanceId: proof.clientInstanceId, generation: String(proof.generation) }) : method === 'POST' ? '/clear' : '';
    const response = await fetch(BASE + suffix, { method, credentials: 'same-origin', redirect: 'error', cache: 'no-store',
        headers: { 'content-type': 'application/json', 'x-earmark-csrf': proof.csrfToken },
        ...(method === 'GET' ? {} : { body: JSON.stringify({ clientInstanceId: proof.clientInstanceId, generation: proof.generation, shareEpoch: epoch, ...(method === 'PUT' ? { text, capturedAt } : {}) }) }),
        signal: AbortSignal.any([AbortSignal.timeout(5000), ...(signal ? [signal] : [])]) });
    if ([401, 403, 409].includes(response.status))
        throw new ScreenFault('revoked');
    if (response.status === 429)
        throw new ScreenFault('retry');
    if (!response.ok)
        throw new ScreenFault('unavailable');
    const result = await response.json();
    if (method === 'PUT' && result.accepted !== true)
        throw new ScreenFault('unavailable');
    if (method === 'POST' && typeof result.cleared !== 'boolean')
        throw new ScreenFault('unavailable');
    if (method === 'PUT' && result.epoch !== epoch)
        throw new ScreenFault('unavailable');
    if (method === 'PUT' && (!Number.isSafeInteger(result.chars) || result.chars < 1 || result.chars > 2000 || typeof result.truncated !== 'boolean' || !Number.isSafeInteger(result.updatedAt) || result.updatedAt < 0))
        throw new ScreenFault('unavailable');
    return result;
}
function policy(value: any): ScreenPolicy {
    if (!Number.isSafeInteger(value.epoch) || value.epoch < 1 || typeof value.shared !== 'boolean' ||
        !Number.isSafeInteger(value.maxChars) || value.maxChars < 1 || value.maxChars > 2000 ||
        !Number.isSafeInteger(value.minIntervalMs) || value.minIntervalMs < 1500 || value.minIntervalMs > 60000)
        throw new ScreenFault('unavailable');
    return { epoch: value.epoch, shared: value.shared, maxChars: value.maxChars, minIntervalMs: value.minIntervalMs };
}
export function browserScreenEnvironment(): ScreenEnvironment {
    return {
        supported: () => typeof navigator.mediaDevices?.getDisplayMedia === 'function' && typeof Worker === 'function' && typeof WebAssembly === 'object',
        now: Date.now, setTimer: (fn, ms) => window.setTimeout(fn, ms), clearTimer: id => window.clearTimeout(id as number),
        choose: () => navigator.mediaDevices.getDisplayMedia({ audio: false, video: { width: { ideal: SCREEN_WIDTH }, height: { ideal: SCREEN_HEIGHT }, frameRate: { ideal: 1, max: 1 } } }) as Promise<ScreenStream>,
        capture: captureDisplay, ocr: localScreenOcr,
        prepare: async (proof, signal) => policy(await request(proof, 'GET', undefined, undefined, signal)),
        put: async (proof, text, at, signal, epoch) => { const result = await request(proof, 'PUT', text, at, signal, epoch); return { chars: result.chars, truncated: result.truncated, updatedAt: result.updatedAt }; },
        clear: async (proof, expectedEpoch) => {
            let stopped: any;
            try {
                stopped = await request(proof, 'POST', undefined, undefined, undefined, expectedEpoch);
            }
            catch (error) {
                if (error instanceof ScreenFault && error.kind === 'revoked')
                    throw error;
            }
            const after = policy(await request(proof, 'GET'));
            if (after.epoch <= expectedEpoch)
                throw new ScreenFault('unavailable');
            return { newerContext: after.shared, applied: stopped?.alreadyFenced === false && stopped?.epoch === expectedEpoch + 1 };
        },
    };
}
