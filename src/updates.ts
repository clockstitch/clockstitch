import { createHash, verify } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { lstat, mkdir, open, readFile, rename, unlink } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import * as z from 'zod';
import type { UpdateStatus } from './model';

export const releases = 'https://github.com/clockstitch/clockstitch/releases';
export const installers = { mac: 'Clockstitch.dmg', windows: 'Clockstitch-Setup.exe' } as const;
export const manifestUrl = releases + '/latest/download/clockstitch-update.json';
export const installerUrl = (version: string, file: string) =>
  releases + '/download/v' + version + '/' + file;
const expiredMessage = 'Update information expired. Check again or open GitHub Releases from Settings.';
export const agent =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36';
const hash = z.string().regex(/^[0-9a-f]{64}$/);
const versionSchema = z.string().regex(/^(0|[1-9]\d{0,7})\.(0|[1-9]\d{0,7})\.(0|[1-9]\d{0,7})$/);
const manifest = z.strictObject({
  version: versionSchema,
  windows: hash,
  mac: hash,
});
type Release = z.infer<typeof manifest> & { expires: number };
export class InstallError extends Error {}
export class ManualInstallError extends InstallError {}
const day = 86400000;
export const installerLimit = 512 * 1024 * 1024;
export function readManifest(bytes: Buffer, keys: string[], now: number): Release {
  const { payload, signature, issued, expires, proof } = JSON.parse(bytes.toString('utf8'));
  if (typeof payload !== 'string' || typeof signature !== 'string') throw Error('Invalid manifest');
  const key = keys.find((pub) => verify(null, Buffer.from(payload), pub, Buffer.from(signature, 'base64')));
  if (!key) throw Error('Invalid signature');
  const next = manifest.parse(JSON.parse(payload));
  if (
    !Number.isSafeInteger(issued) ||
    !Number.isSafeInteger(expires) ||
    issued > now + 300000 ||
    expires <= issued ||
    expires - issued > 90 * day ||
    typeof proof !== 'string' ||
    !verify(null, Buffer.from(JSON.stringify([payload, issued, expires])), key, Buffer.from(proof, 'base64'))
  )
    throw Error('Invalid validity period');
  return { ...next, expires };
}
function newer(candidate: string, current: string) {
  const old = current.split('.').map(Number);
  for (const [index, value] of candidate.split('.').map(Number).entries()) {
    if (old[index] !== value) return value > old[index];
  }
  return false;
}

export async function download(
  url: string,
  limit: number,
  consume: (chunk: Uint8Array, total?: number) => Promise<void>,
) {
  const controller = new AbortController();
  const expire = () => controller.abort();
  let timer = setTimeout(expire, 15000);
  try {
    const res = await fetch(url, {
      headers: { 'User-Agent': agent },
      credentials: 'omit',
      signal: controller.signal,
    });
    if (!res.ok || !res.body) throw Error('Download unavailable.');
    const rawLength = Number(res.headers.get('content-length'));
    const total = Number.isFinite(rawLength) && rawLength > 0 && rawLength <= limit ? rawLength : undefined;
    if (rawLength > limit) throw Error('Unexpected download size.');
    if (limit > 65536) {
      clearTimeout(timer);
      timer = setTimeout(expire, 60000);
    }
    let size = 0;
    for await (const bytes of res.body as unknown as AsyncIterable<Uint8Array>) {
      if (limit > 65536) timer.refresh();
      size += bytes.byteLength;
      if (size > limit) throw Error('Unexpected download size.');
      await consume(bytes, total);
    }
    if (!size) throw Error('Empty response.');
  } catch (error) {
    if (controller.signal.aborted)
      throw Error('Download timed out. Check your connection and retry.', { cause: error });
    throw error;
  } finally {
    clearTimeout(timer);
    controller.abort();
  }
}

export class Updates {
  private release?: Release;
  private floor?: string;
  private state: UpdateStatus;
  constructor(
    private options: {
      current: string;
      restartFailed?: boolean;
      // The replaced version came back because the new one did not start.
      restored?: boolean;
      // Read on every check, so a changed setting applies without a restart.
      autoDownload?: () => boolean;
      publicKeys: string[];
      clock?: () => number;
      windows: boolean;
      cache: string;
      floorFile?: string;
      change: (status: UpdateStatus) => void;
      install: (path: string, version: string, expires: number) => Promise<void>;
      download?: typeof download;
    },
  ) {
    this.state = options.restartFailed
      ? {
          current: options.current,
          stage: 'error',
          restartFailed: true,
          manualDownload: true,
          error: options.restored
            ? 'The new version did not start, so Clockstitch went back to this one. Your projects and time entries are still here.'
            : 'Close any open connector sessions and check for updates again.',
        }
      : { current: options.current, stage: 'idle' };
  }
  status() {
    return this.state;
  }
  private send(
    stage: UpdateStatus['stage'],
    details: Pick<UpdateStatus, 'progress' | 'error' | 'notice' | 'manualDownload'> = {},
  ) {
    this.state = {
      current: this.options.current,
      latest: this.release?.version,
      stage,
      ...details,
    };
    this.options.change(this.state);
    return this.state;
  }
  private get file() {
    return this.options.windows ? installers.windows : installers.mac;
  }
  private get path() {
    return join(this.options.cache, this.file);
  }
  // The floor is the newest version whose signed manifest this profile has verified.
  // Save it before the download: whoever can replay an older manifest can also stall
  // a transfer, and with automatic downloads off there may never be one.
  private async loadFloor() {
    if (this.floor) return this.floor;
    let best = this.options.current;
    if (this.options.floorFile) {
      try {
        const stat = await lstat(this.options.floorFile);
        if (stat.isFile() && stat.size > 0 && stat.size <= 128) {
          const parsed = versionSchema.safeParse(
            JSON.parse(await readFile(this.options.floorFile, 'utf8'))?.version,
          );
          if (parsed.success && newer(parsed.data, best)) best = parsed.data;
        }
      } catch {
        // Missing or unreadable floor starts from the installed version.
      }
    }
    this.floor = best;
    return best;
  }
  private async saveFloor(version: string) {
    const floor = await this.loadFloor();
    if (!newer(version, floor)) return;
    this.floor = version;
    const target = this.options.floorFile;
    if (!target) return;
    await mkdir(dirname(target), { recursive: true, mode: 0o700 });
    const tmp = target + '.partial';
    await unlink(tmp).catch(() => {});
    const handle = await open(tmp, 'wx', 0o600);
    try {
      await handle.writeFile(JSON.stringify({ version }));
      await handle.sync();
    } finally {
      await handle.close();
    }
    await rename(tmp, target);
  }
  private checksum(release: Release) {
    return this.options.windows ? release.windows : release.mac;
  }
  // This directory is private to the single running profile. Never trust the
  // cache name or a previous process's decision that its contents were valid.
  private async cacheExists() {
    return (await lstat(this.options.cache).catch(() => undefined))?.isDirectory();
  }
  private async matches(release: Release) {
    const stat = await lstat(this.path).catch(() => undefined);
    if (!stat?.isFile() || !stat.size || stat.size > installerLimit) return false;
    const digest = createHash('sha256');
    for await (const chunk of createReadStream(this.path)) digest.update(chunk);
    return digest.digest('hex') === this.checksum(release);
  }
  private async clearCache() {
    if (!(await this.cacheExists())) return;
    await unlink(this.path + '.partial').catch(() => {});
    await unlink(this.path).catch(() => {});
  }
  private async expired() {
    await this.clearCache();
    this.release = undefined;
    return this.send('error', { error: expiredMessage, manualDownload: true });
  }
  // "Latest" moved back below a version already verified here. That is a withdrawn
  // release or a replayed manifest, and both look the same. Never follow it back.
  private async withdrawn(floor: string, offered: string) {
    await this.clearCache();
    this.release = undefined;
    const behind = newer(offered, this.options.current);
    return this.send('withdrawn', {
      notice:
        'Clockstitch ' +
        floor +
        ' is no longer the latest release. ' +
        (behind
          ? 'Your version stays in place until a newer one is published. To use ' +
            offered +
            ' now, open GitHub Releases.'
          : 'Keep using your version. The next update will appear here.'),
      ...(behind ? { manualDownload: true } : {}),
    });
  }
  // Leaves a verified installer in the cache, or returns false if that needs a transfer.
  private async prepare(release: Release, transfer: boolean) {
    await mkdir(this.options.cache, { recursive: true, mode: 0o700 });
    if (!(await this.cacheExists())) throw Error('Invalid update directory');
    const partial = this.path + '.partial';
    await unlink(partial).catch(() => {});
    if (await this.matches(release)) return true;
    if (!transfer) return false;
    await unlink(this.path).catch(() => {});
    this.send('downloading');
    const handle = await open(partial, 'wx', 0o600);
    const digest = createHash('sha256');
    let received = 0,
      lastPercent = 0;
    try {
      const get = this.options.download ?? download;
      await get(installerUrl(release.version, this.file), installerLimit, async (bytes, total) => {
        digest.update(bytes);
        await handle.writeFile(bytes);
        received += bytes.byteLength;
        if (total) {
          const percent = Math.min(99, Math.floor((received * 100) / total));
          if (percent > lastPercent) {
            lastPercent = percent;
            this.send('downloading', { progress: percent });
          }
        }
      });
      await handle.sync();
    } finally {
      await handle.close();
    }
    if (digest.digest('hex') !== this.checksum(release)) throw Error('Checksum mismatch');
    await rename(partial, this.path);
    return true;
  }
  // A check downloads only while automatic downloads are on. An explicit download
  // starts from a fresh manifest, so it can never fetch a superseded offer.
  async run(action: 'check' | 'download' | 'install') {
    if (['checking', 'downloading', 'installing', 'restarting'].includes(this.state.stage)) return this.state;
    const { current, publicKeys, install, clock = Date.now, download: get = download } = this.options;
    const { stage } = this.state;
    let transfer = action === 'download' || (this.options.autoDownload?.() ?? true);
    let replaced: { floor: string; offered: string } | undefined;
    if (action !== 'install') {
      this.send('checking');
      let next: Release;
      try {
        const chunks: Uint8Array[] = [];
        await get(manifestUrl, 65536, async (bytes) => {
          chunks.push(bytes);
        });
        next = readManifest(Buffer.concat(chunks), publicKeys, clock());
      } catch {
        // A routine offline check must not take away a verified, unexpired restart.
        if (this.release && this.release.expires <= clock()) return this.expired();
        if (stage === 'ready' || (stage === 'available' && action === 'check')) return this.send(stage);
        return this.send('error', {
          error: 'Could not verify the latest version. Check your connection and try again.',
        });
      }
      const now = clock();
      const floor = await this.loadFloor();
      if (this.release && this.release.expires <= now) this.release = undefined;
      // An older or replayed offer must not displace a valid newer one or roll back past a verified version.
      if (newer(floor, current) && newer(floor, next.version)) {
        if (!this.release) return this.withdrawn(floor, next.version);
        // Keep a finished download, but stop fetching a version that is no longer offered.
        replaced = { floor, offered: next.version };
        transfer = false;
      } else if (next.expires <= now && newer(next.version, current)) {
        if (!this.release || newer(next.version, this.release.version)) return this.expired();
      } else if (!this.release || !newer(this.release.version, next.version)) {
        if (newer(next.version, current)) {
          await this.saveFloor(next.version).catch(() => {});
          this.release = next;
        } else {
          this.release = undefined;
        }
      }
      if (!this.release) {
        await this.clearCache();
        return this.send('current');
      }
    } else if (stage !== 'ready' || !this.release) {
      // Neither a manifest nor an unfinished download authorizes a restart.
      return this.state;
    }
    const release = this.release;
    try {
      if (action !== 'install') {
        if (!(await this.prepare(release, transfer)))
          return replaced ? this.withdrawn(replaced.floor, replaced.offered) : this.send('available');
        if (release.expires <= clock()) return this.expired();
        return this.send('ready');
      }
      this.send('installing');
      if (release.expires <= clock()) return this.expired();
      // The user may have waited days before clicking Restart to update.
      if (!(await this.cacheExists()) || !(await this.matches(release))) throw Error('Checksum mismatch');
      if (release.expires <= clock()) return this.expired();
      await install(this.path, release.version, release.expires);
      return this.send('restarting');
    } catch (error) {
      if (release.expires <= clock()) return this.expired();
      await this.clearCache();
      if (error instanceof ManualInstallError)
        return this.send('error', { error: error.message, manualDownload: true });
      return this.send('error', {
        error:
          error instanceof InstallError
            ? error.message
            : error instanceof Error &&
                /^(Download timed out|Download unavailable|Unexpected download size|Checksum mismatch|Empty response)/.test(
                  error.message,
                )
              ? error.message + ' Your installed version is unchanged.'
              : action !== 'install'
                ? 'Could not download the update. Check your connection and try again.'
                : 'Could not install the update. Your installed version is unchanged. Try again.',
      });
    }
  }
}
