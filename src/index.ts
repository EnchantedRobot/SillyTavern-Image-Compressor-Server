import bodyParser from 'body-parser';
import { Router } from 'express';
import { Chalk } from 'chalk';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import sharp from 'sharp';

const execFileAsync = promisify(execFile);
// eslint-disable-next-line @typescript-eslint/no-var-requires
const _pngquantModule = require('pngquant-bin');
const pngquantBin: string = _pngquantModule?.default ?? _pngquantModule;

const chalk = new Chalk();
const MODULE_NAME = '[SillyTavern-Image-Compressor]';

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const TEXT_CHUNK_TYPES = new Set(['tEXt', 'zTXt', 'iTXt']);

interface PluginInfo {
    id: string;
    name: string;
    description: string;
}

interface Plugin {
    init: (router: Router) => Promise<void>;
    exit: () => Promise<void>;
    info: PluginInfo;
}

interface Chunk {
    type: string;
    data: Buffer;
}

interface CompressionResult {
    filesScanned: number;
    filesSkipped: number;
    filesCompressed: number;
    bytesSaved: number;
    errors: string[];
}

// ---------------------------------------------------------------------------
// State tracking
// ---------------------------------------------------------------------------

const STATE_FILENAME = '.compress_state.json';
const STATE_SAVE_INTERVAL = 500;

type State = Record<string, { size: number }>;

function loadState(stateFile: string): State {
    try {
        return JSON.parse(fs.readFileSync(stateFile, 'utf8')) as State;
    } catch {
        return {};
    }
}

function saveState(stateFile: string, state: State): void {
    fs.writeFileSync(stateFile, JSON.stringify(state, null, 2));
}

function stateKey(filePath: string, userDir: string): string {
    return path.relative(userDir, filePath);
}

function alreadyProcessed(filePath: string, userDir: string, state: State): boolean {
    const entry = state[stateKey(filePath, userDir)];
    if (!entry) return false;
    try {
        return entry.size === fs.statSync(filePath).size;
    } catch {
        return false;
    }
}

function recordProcessed(filePath: string, userDir: string, state: State): void {
    try {
        state[stateKey(filePath, userDir)] = { size: fs.statSync(filePath).size };
    } catch {
        // file may have been removed; skip recording
    }
}

// ---------------------------------------------------------------------------
// PNG chunk helpers (mirrors compress.py)
// ---------------------------------------------------------------------------

function crc32(data: Buffer): number {
    let crc = 0xffffffff;
    for (const byte of data) {
        crc ^= byte;
        for (let i = 0; i < 8; i++) {
            crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
        }
    }
    return (crc ^ 0xffffffff) >>> 0;
}

function readPngChunks(data: Buffer): Chunk[] {
    const chunks: Chunk[] = [];
    let pos = 8; // skip 8-byte PNG signature
    while (pos + 12 <= data.length) {
        const length = data.readUInt32BE(pos);
        const type = data.subarray(pos + 4, pos + 8).toString('ascii');
        const chunkData = Buffer.from(data.subarray(pos + 8, pos + 8 + length));
        chunks.push({ type, data: chunkData });
        pos += 12 + length; // 4 length + 4 type + N data + 4 crc
    }
    return chunks;
}

function writePngChunks(chunks: Chunk[]): Buffer {
    const parts: Buffer[] = [PNG_SIGNATURE];
    for (const chunk of chunks) {
        const typeBuffer = Buffer.from(chunk.type, 'ascii');
        const lengthBuffer = Buffer.allocUnsafe(4);
        lengthBuffer.writeUInt32BE(chunk.data.length, 0);
        const crcBuffer = Buffer.allocUnsafe(4);
        crcBuffer.writeUInt32BE(crc32(Buffer.concat([typeBuffer, chunk.data])), 0);
        parts.push(lengthBuffer, typeBuffer, chunk.data, crcBuffer);
    }
    return Buffer.concat(parts);
}

function extractTextChunks(data: Buffer): Chunk[] {
    if (!data.subarray(0, 8).equals(PNG_SIGNATURE)) return [];
    return readPngChunks(data).filter(c => TEXT_CHUNK_TYPES.has(c.type));
}

function injectTextChunks(data: Buffer, textChunks: Chunk[]): Buffer {
    const chunks = readPngChunks(data);
    const result: Chunk[] = [];
    let injected = false;
    for (const chunk of chunks) {
        if (TEXT_CHUNK_TYPES.has(chunk.type)) continue; // strip old text chunks
        result.push(chunk);
        if (chunk.type === 'IHDR' && !injected) {
            result.push(...textChunks);
            injected = true;
        }
    }
    return writePngChunks(result);
}

// ---------------------------------------------------------------------------
// File collection
// ---------------------------------------------------------------------------

async function collectFiles(root: string): Promise<{ pngs: string[]; jpgs: string[]; webps: string[] }> {
    const pngs: string[] = [];
    const jpgs: string[] = [];
    const webps: string[] = [];
    const PNG_EXTS = new Set(['.png']);
    const JPG_EXTS = new Set(['.jpg', '.jpeg']);
    const WEBP_EXTS = new Set(['.webp']);

    async function walk(dir: string): Promise<void> {
        let entries: fs.Dirent[];
        try {
            entries = await fs.promises.readdir(dir, { withFileTypes: true });
        } catch {
            return;
        }
        for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
            const fullPath = path.join(dir, entry.name);
            if (entry.isDirectory()) {
                await walk(fullPath);
            } else if (entry.isFile()) {
                const ext = path.extname(entry.name).toLowerCase();
                if (PNG_EXTS.has(ext)) pngs.push(fullPath);
                else if (JPG_EXTS.has(ext)) jpgs.push(fullPath);
                else if (WEBP_EXTS.has(ext)) webps.push(fullPath);
            }
        }
    }

    await walk(root);
    return { pngs, jpgs, webps };
}

// ---------------------------------------------------------------------------
// Stats
// ---------------------------------------------------------------------------

type ImageKind = 'png' | 'jpg' | 'gif' | 'webp' | 'other';

interface TypeStat {
    count: number;
    bytes: number;
}

interface DirStats {
    totalFiles: number;
    totalBytes: number;
    byType: Record<ImageKind, TypeStat>;
}

function classifyExt(ext: string): ImageKind {
    switch (ext) {
        case '.png':
            return 'png';
        case '.jpg':
        case '.jpeg':
            return 'jpg';
        case '.gif':
            return 'gif';
        case '.webp':
            return 'webp';
        default:
            return 'other';
    }
}

function emptyDirStats(): DirStats {
    return {
        totalFiles: 0,
        totalBytes: 0,
        byType: {
            png: { count: 0, bytes: 0 },
            jpg: { count: 0, bytes: 0 },
            gif: { count: 0, bytes: 0 },
            webp: { count: 0, bytes: 0 },
            other: { count: 0, bytes: 0 },
        },
    };
}

async function collectDirStats(root: string): Promise<DirStats> {
    const stats = emptyDirStats();
    if (!fs.existsSync(root)) return stats;

    async function walk(dir: string): Promise<void> {
        let entries: fs.Dirent[];
        try {
            entries = await fs.promises.readdir(dir, { withFileTypes: true });
        } catch {
            return;
        }
        for (const entry of entries) {
            const fullPath = path.join(dir, entry.name);
            if (entry.isDirectory()) {
                await walk(fullPath);
            } else if (entry.isFile()) {
                if (entry.name === STATE_FILENAME) continue;
                let size: number;
                try {
                    size = (await fs.promises.stat(fullPath)).size;
                } catch {
                    continue;
                }
                const kind = classifyExt(path.extname(entry.name).toLowerCase());
                stats.byType[kind].count++;
                stats.byType[kind].bytes += size;
                stats.totalFiles++;
                stats.totalBytes += size;
            }
        }
    }

    await walk(root);
    return stats;
}

// ---------------------------------------------------------------------------
// Compression
// ---------------------------------------------------------------------------

function computeScaledDimensions(
    w: number,
    h: number,
    maxDimension: number,
    minDimension: number,
): { newW: number; newH: number } | null {
    if (maxDimension <= 0 || Math.max(w, h) <= maxDimension) return null;
    let scale = maxDimension / Math.max(w, h);
    if (minDimension > 0 && Math.min(w, h) * scale < minDimension) {
        scale = minDimension / Math.min(w, h);
    }
    if (scale >= 1) return null;
    return { newW: Math.round(w * scale), newH: Math.round(h * scale) };
}

function tmpPath(suffix: string): string {
    return path.join(os.tmpdir(), `st-imgcmp-${Date.now()}-${Math.random().toString(36).slice(2)}${suffix}`);
}

function formatBytes(n: number): string {
    if (n < 1024) return `${n} B`;
    if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
    return `${(n / 1024 / 1024).toFixed(1)} MB`;
}

const WEBP_QUALITY = 90;
const WEBP_EFFORT = 6;

/**
 * Tries converting a PNG/JPG to WEBP in place (same basename, .webp extension).
 * Overwrites any stale .webp at the destination — that only happens when the
 * source was freshly (re)downloaded as PNG/JPG, which we treat as the newer copy.
 * Returns true if the conversion happened (caller should skip further compression).
 */
async function tryConvertToWebp(
    filePath: string,
    maxDimension: number,
    minDimension: number,
    result: CompressionResult,
): Promise<boolean> {
    const originalData = await fs.promises.readFile(filePath);
    const originalSize = originalData.length;

    const meta = await sharp(originalData).metadata();
    let pipeline = sharp(originalData);
    const dims = computeScaledDimensions(meta.width ?? 0, meta.height ?? 0, maxDimension, minDimension);
    if (dims) {
        pipeline = pipeline.resize(dims.newW, dims.newH, { kernel: 'lanczos3' });
    }

    const webpData = await pipeline.webp({ quality: WEBP_QUALITY, effort: WEBP_EFFORT }).toBuffer();
    // when we downscaled, accept even if the byte count didn't shrink — the smaller
    // dimensions are the win; otherwise only convert if WEBP is actually smaller
    if (!dims && webpData.length >= originalSize) return false;

    const destPath = path.join(path.dirname(filePath), `${path.parse(filePath).name}.webp`);
    await fs.promises.writeFile(destPath, webpData);
    await fs.promises.unlink(filePath);

    result.filesCompressed++;
    result.bytesSaved += originalSize - webpData.length;
    console.log(chalk.green(MODULE_NAME), `WEBP ${path.basename(filePath)} -> ${path.basename(destPath)}: ${formatBytes(originalSize)} -> ${formatBytes(webpData.length)}`);
    return true;
}

async function compressPng(
    filePath: string,
    preserveMetadata: boolean,
    maxDimension: number,
    minDimension: number,
    result: CompressionResult,
): Promise<void> {
    const originalData = await fs.promises.readFile(filePath);
    const originalSize = originalData.length;
    const textChunks = preserveMetadata ? extractTextChunks(originalData) : [];

    let tmpResized: string | null = null;
    let tmpOut: string | null = null;

    try {
        let pngquantInput = filePath;

        const meta = await sharp(originalData).metadata();
        const dims = computeScaledDimensions(meta.width ?? 0, meta.height ?? 0, maxDimension, minDimension);
        if (dims) {
            const resized = await sharp(originalData)
                .resize(dims.newW, dims.newH, { kernel: 'lanczos3' })
                .png()
                .toBuffer();
            tmpResized = tmpPath('.png');
            await fs.promises.writeFile(tmpResized, resized);
            pngquantInput = tmpResized;
        }

        tmpOut = tmpPath('.png');

        let pngquantSucceeded = false;
        try {
            await execFileAsync(pngquantBin, ['--force', '--skip-if-larger', '--output', tmpOut, '--', pngquantInput]);
            pngquantSucceeded = true;
        } catch (err: any) {
            // exit code 98 means pngquant skipped because output would be larger — not an error
            if (err.code !== 98) throw err;
        }

        let candidatePath: string | null = null;
        if (pngquantSucceeded && fs.existsSync(tmpOut) && fs.statSync(tmpOut).size > 0) {
            candidatePath = tmpOut;
        } else if (tmpResized) {
            // pngquant skipped but we still need to write the resized version
            candidatePath = tmpResized;
        }

        if (!candidatePath) return;

        let candidateData: Buffer = await fs.promises.readFile(candidatePath);
        if (textChunks.length > 0) {
            candidateData = injectTextChunks(candidateData, textChunks);
        }

        const newSize = candidateData.length;
        if (newSize < originalSize || tmpResized !== null) {
            await fs.promises.writeFile(filePath, candidateData);
            const saved = originalSize - newSize;
            result.filesCompressed++;
            if (saved > 0) {
                result.bytesSaved += saved;
                console.log(chalk.green(MODULE_NAME), `PNG  ${path.basename(filePath)}: ${formatBytes(originalSize)} -> ${formatBytes(newSize)}`);
            }
        }
    } finally {
        if (tmpResized) await fs.promises.unlink(tmpResized).catch(() => {});
        if (tmpOut) await fs.promises.unlink(tmpOut).catch(() => {});
    }
}

async function compressJpg(
    filePath: string,
    quality: number,
    maxDimension: number,
    minDimension: number,
    result: CompressionResult,
): Promise<void> {
    const originalData = await fs.promises.readFile(filePath);
    const originalSize = originalData.length;

    const meta = await sharp(originalData).metadata();
    let pipeline = sharp(originalData);

    const dims = computeScaledDimensions(meta.width ?? 0, meta.height ?? 0, maxDimension, minDimension);
    if (dims) {
        pipeline = pipeline.resize(dims.newW, dims.newH, { kernel: 'lanczos3' });
    }

    const compressed = await pipeline.jpeg({ quality, mozjpeg: true, progressive: true }).toBuffer();
    if (compressed.length < originalSize) {
        await fs.promises.writeFile(filePath, compressed);
        result.bytesSaved += originalSize - compressed.length;
        result.filesCompressed++;
        console.log(chalk.green(MODULE_NAME), `JPG  ${path.basename(filePath)}: ${formatBytes(originalSize)} -> ${formatBytes(compressed.length)}`);
    }
}

/**
 * Existing WEBP files are already in our target format, so we don't re-encode
 * for quality. We only touch them when they're oversized, downscaling to the
 * dimension caps (this also catches full-resolution WEBPs left by the earlier
 * conversion bug). Correctly-sized WEBPs are left untouched.
 */
async function compressWebp(
    filePath: string,
    maxDimension: number,
    minDimension: number,
    result: CompressionResult,
): Promise<void> {
    const originalData = await fs.promises.readFile(filePath);
    const originalSize = originalData.length;

    const meta = await sharp(originalData).metadata();
    const dims = computeScaledDimensions(meta.width ?? 0, meta.height ?? 0, maxDimension, minDimension);
    if (!dims) return; // not oversized — leave it alone

    const resized = await sharp(originalData)
        .resize(dims.newW, dims.newH, { kernel: 'lanczos3' })
        .webp({ quality: WEBP_QUALITY, effort: WEBP_EFFORT })
        .toBuffer();

    await fs.promises.writeFile(filePath, resized);
    result.filesCompressed++;
    const saved = originalSize - resized.length;
    if (saved > 0) result.bytesSaved += saved;
    console.log(chalk.green(MODULE_NAME), `WEBP ${path.basename(filePath)}: ${formatBytes(originalSize)} -> ${formatBytes(resized.length)} (resized to ${dims.newW}x${dims.newH})`);
}

// ---------------------------------------------------------------------------
// Plugin
// ---------------------------------------------------------------------------

const PROGRESS_INTERVAL = 1; // send a progress update after every file

interface FileTask {
    filePath: string;
    type: 'png' | 'jpg' | 'webp';
    preserveMetadata: boolean;
    maxDim: number;
    minDim: number;
    allowWebp: boolean;
}

type ProgressSender = (current: number, total: number) => void;

function resolveUserDir(user: string): { userDir: string; status: number; error?: string } {
    if (!user || user.includes('..') || path.isAbsolute(user)) {
        return { userDir: '', status: 400, error: 'Invalid user value' };
    }
    const userDir = path.join(process.cwd(), 'data', user);
    if (!fs.existsSync(userDir)) {
        return { userDir: '', status: 404, error: `User directory not found: data/${user}` };
    }
    return { userDir, status: 200 };
}

async function buildTaskList(userDir: string): Promise<FileTask[]> {
    const targets = [
        { dir: path.join(userDir, 'user', 'images'), preserveMetadata: false, maxDim: 2048, minDim: 512, allowWebp: true },
        // characters/ must stay PNG/JPG — character cards embed their JSON in PNG text chunks, which WEBP has no equivalent for
        { dir: path.join(userDir, 'characters'), preserveMetadata: true, maxDim: 2048, minDim: 512, allowWebp: false },
    ];

    const tasks: FileTask[] = [];
    for (const target of targets) {
        if (!fs.existsSync(target.dir)) {
            console.log(chalk.yellow(MODULE_NAME), `Skipping missing directory: ${target.dir}`);
            continue;
        }
        const { pngs, jpgs, webps } = await collectFiles(target.dir);
        for (const f of pngs) tasks.push({ filePath: f, type: 'png', preserveMetadata: target.preserveMetadata, maxDim: target.maxDim, minDim: target.minDim, allowWebp: target.allowWebp });
        for (const f of jpgs) tasks.push({ filePath: f, type: 'jpg', preserveMetadata: target.preserveMetadata, maxDim: target.maxDim, minDim: target.minDim, allowWebp: target.allowWebp });
        for (const f of webps) tasks.push({ filePath: f, type: 'webp', preserveMetadata: target.preserveMetadata, maxDim: target.maxDim, minDim: target.minDim, allowWebp: target.allowWebp });
    }
    return tasks;
}

async function runCompression(userDir: string, onProgress?: ProgressSender): Promise<CompressionResult> {
    const stateFile = path.join(userDir, STATE_FILENAME);
    const state = loadState(stateFile);
    const tasks = await buildTaskList(userDir);
    const total = tasks.length;

    const result: CompressionResult = {
        filesScanned: total,
        filesSkipped: 0,
        filesCompressed: 0,
        bytesSaved: 0,
        errors: [],
    };

    let current = 0;
    let stateSaveCounter = 0;

    for (const task of tasks) {
        current++;

        if (alreadyProcessed(task.filePath, userDir, state)) {
            result.filesSkipped++;
        } else {
            try {
                if (task.type === 'webp') {
                    await compressWebp(task.filePath, task.maxDim, task.minDim, result);
                } else {
                    const converted = task.allowWebp && (await tryConvertToWebp(task.filePath, task.maxDim, task.minDim, result));
                    if (!converted) {
                        if (task.type === 'png') {
                            await compressPng(task.filePath, task.preserveMetadata, task.maxDim, task.minDim, result);
                        } else {
                            await compressJpg(task.filePath, 75, task.maxDim, task.minDim, result);
                        }
                    }
                }
            } catch (err) {
                const msg = `${task.type.toUpperCase()} error ${path.basename(task.filePath)}: ${err}`;
                result.errors.push(msg);
                console.error(chalk.red(MODULE_NAME), msg);
            }
            recordProcessed(task.filePath, userDir, state);
            stateSaveCounter++;
            if (stateSaveCounter % STATE_SAVE_INTERVAL === 0) {
                saveState(stateFile, state);
            }
        }

        if (current % PROGRESS_INTERVAL === 0 || current === total) {
            onProgress?.(current, total);
        }
    }

    saveState(stateFile, state);

    console.log(
        chalk.green(MODULE_NAME),
        `Done — scanned: ${result.filesScanned}, skipped: ${result.filesSkipped}, compressed: ${result.filesCompressed}, saved: ${formatBytes(result.bytesSaved)}`,
    );

    return result;
}

function startSse(res: import('express').Response): (data: object) => void {
    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no');
    res.flushHeaders();
    return (data: object) => {
        res.write(`data: ${JSON.stringify(data)}\n\n`);
        // flush through any compression middleware that may be buffering the stream
        if (typeof (res as any).flush === 'function') {
            (res as any).flush();
        }
    };
}

export async function init(router: Router): Promise<void> {
    const jsonParser = bodyParser.json();

    router.post('/probe', (_req, res) => res.sendStatus(204));

    router.get('/users', async (_req, res) => {
        try {
            const dataDir = path.join(process.cwd(), 'data');
            const entries = await fs.promises.readdir(dataDir, { withFileTypes: true });
            const users = (await Promise.all(
                entries
                    .filter(e => e.isDirectory())
                    .map(async e => {
                        const hasSettings = await fs.promises.access(path.join(dataDir, e.name, 'settings.json')).then(() => true).catch(() => false);
                        return hasSettings ? e.name : null;
                    }),
            )).filter((name): name is string => name !== null).sort();
            return res.json({ users });
        } catch (err) {
            console.error(chalk.red(MODULE_NAME), 'Failed to list users', err);
            return res.status(500).json({ error: 'Could not read data directory' });
        }
    });

    router.post('/stats', jsonParser, async (req, res) => {
        const user = String(req.body?.user ?? '').trim();
        const { userDir, status, error } = resolveUserDir(user);
        if (error) return res.status(status).json({ error });

        const [images, characters] = await Promise.all([
            collectDirStats(path.join(userDir, 'user', 'images')),
            collectDirStats(path.join(userDir, 'characters')),
        ]);

        return res.json({ images, characters });
    });

    router.post('/compress', jsonParser, async (req, res) => {
        const user = String(req.body?.user ?? '').trim();
        const { userDir, status, error } = resolveUserDir(user);
        if (error) return res.status(status).json({ error });

        const send = startSse(res);
        const result = await runCompression(userDir, (current, total) => {
            send({ type: 'progress', current, total, percent: Math.round((current / total) * 100) });
        });
        send({ type: 'complete', result });
        return res.end();
    });

    router.post('/reprocess-all', jsonParser, async (req, res) => {
        const user = String(req.body?.user ?? '').trim();
        const { userDir, status, error } = resolveUserDir(user);
        if (error) return res.status(status).json({ error });

        const stateFile = path.join(userDir, STATE_FILENAME);
        try {
            await fs.promises.unlink(stateFile);
            console.log(chalk.yellow(MODULE_NAME), `Cleared state for user: ${user}`);
        } catch {
            // no state file yet — that's fine
        }

        const send = startSse(res);
        const result = await runCompression(userDir, (current, total) => {
            send({ type: 'progress', current, total, percent: Math.round((current / total) * 100) });
        });
        send({ type: 'complete', result });
        return res.end();
    });

    console.log(chalk.green(MODULE_NAME), 'Plugin loaded!');
}

export async function exit(): Promise<void> {
    console.log(chalk.yellow(MODULE_NAME), 'Plugin exited');
}

export const info: PluginInfo = {
    id: 'image-compressor',
    name: 'Image Compressor',
    description: 'Compress PNG and JPEG images in SillyTavern user directories.',
};

const plugin: Plugin = {
    init,
    exit,
    info,
};

export default plugin;
