# SillyTavern Image Compressor

Server plugin to compress PNG and JPEG images in SillyTavern user directories using [pngquant](https://pngquant.org/) and [sharp](https://sharp.pixelplumbing.com/).

Compression targets per user directory:

| Directory | PNG metadata | Max dimension | WEBP conversion |
|---|---|---|---|
| `data/{user}/user/images/` | Not preserved | 2048px | Yes |
| `data/{user}/characters/` | Preserved (`chara` chunk) | None | Never |

JPEG files in all directories are re-encoded at quality 75 with mozjpeg (progressive), capped at 1920px on the longest side.

For every PNG/JPG in `user/images/`, a WEBP (quality 90) encode is tried first. If it comes out smaller than the original — true for almost all photographic/AI-generated images — the file is replaced with a same-basename `.webp` and the original is deleted. If WEBP doesn't help (e.g. small flat-color icons), the file falls back to the normal PNG/JPG compression above. `characters/` is never converted to WEBP: character cards store their JSON in a PNG `chara` text chunk, which WEBP can't carry, so converting them would corrupt the card.

Converted files don't need separate tracking: once a file becomes `.webp` it's no longer picked up by the PNG/JPG scan, so it's automatically skipped on future runs. If a file is later redownloaded as PNG/JPG (e.g. after a manual re-fetch), it's treated as a fresh file — any stale `.webp` from a prior conversion at the same path is overwritten.

## How to use

Both endpoints accept a JSON body with a `user` field matching the folder name under `data/` (e.g. `"default-user"`), and both respond with a [Server-Sent Events](https://developer.mozilla.org/en-US/docs/Web/API/Server-sent_events) stream.

The stream emits a progress event after every file, followed by a single completion event:

```ts
// Sent every 50 files
{ type: 'progress', current: number, total: number, percent: number }

// Sent once at the end
{ type: 'complete', result: CompressionResult }

interface CompressionResult {
    filesScanned: number;
    filesSkipped: number;
    filesCompressed: number;
    bytesSaved: number;
    errors: string[];
}
```

Because the endpoints use `POST` with a request body, use `fetch` with a `ReadableStream` reader rather than `EventSource` (which only supports `GET`):

```js
const response = await fetch('/api/plugins/image-compressor/compress', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ user: 'default-user' }),
});

const reader = response.body.getReader();
const decoder = new TextDecoder();
let buffer = '';

while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    for (const line of buffer.split('\n')) {
        if (line.startsWith('data: ')) {
            const event = JSON.parse(line.slice(6));
            if (event.type === 'progress') {
                console.log(`${event.percent}% (${event.current}/${event.total})`);
            } else if (event.type === 'complete') {
                console.log('Done:', event.result);
            }
        }
    }
    buffer = buffer.includes('\n') ? buffer.slice(buffer.lastIndexOf('\n') + 1) : buffer;
}
```

### Stats

`POST /api/plugins/image-compressor/stats`

Returns file counts and total bytes per directory (`images` = `user/images/`, `characters` = `characters/`), broken down by type (`png`, `jpg`, `gif`, `webp`, `other`). Plain JSON response, no SSE.

```bash
curl -X POST http://localhost:8000/api/plugins/image-compressor/stats \
  -H "Content-Type: application/json" \
  -d '{"user": "default-user"}'
```

```ts
interface StatsResponse {
    images: DirStats;
    characters: DirStats;
}

interface DirStats {
    totalFiles: number;
    totalBytes: number;
    byType: Record<'png' | 'jpg' | 'gif' | 'webp' | 'other', { count: number; bytes: number }>;
}
```

### Compress

`POST /api/plugins/image-compressor/compress`

Runs compression, skipping any file that was already processed in a previous run. Progress is stored in `data/{user}/.compress_state.json` and saved incrementally every 500 files, so a crash mid-run won't lose all progress.

```bash
curl -X POST http://localhost:8000/api/plugins/image-compressor/compress \
  -H "Content-Type: application/json" \
  -d '{"user": "default-user"}'
```

### Reprocess all

`POST /api/plugins/image-compressor/reprocess-all`

Deletes the state file for the given user, then runs compression on every file from scratch. Use this after updating compression settings or if you want to recheck previously skipped files.

```bash
curl -X POST http://localhost:8000/api/plugins/image-compressor/reprocess-all \
  -H "Content-Type: application/json" \
  -d '{"user": "default-user"}'
```

## How to install

1. Before you begin, make sure you set `enableServerPlugins` to `true` in the `config.yaml` file of SillyTavern.

2. Open a terminal in your SillyTavern directory, then run the following:

```bash
cd plugins
git clone https://github.com/mjnitz02/SillyTavern-Image-Compressor-Server
cd SillyTavern-Image-Compressor-Server
npm install --omit=dev
```

3. Restart the SillyTavern server.

> [!NOTE]
> The pre-built `dist/plugin.js` is included in the repository — **no build step is required after cloning**. `npm install --omit=dev` only installs the runtime dependencies (`sharp` and `pngquant-bin`), which ship their own platform binaries and are downloaded automatically. No system packages are required.

## How to build

Clone the repository, then run `npm install`.

```bash
# Debug build
npm run build:dev
# Prod build
npm run build
```

## License

MIT
