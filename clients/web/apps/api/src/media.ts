import type { MediaAttachment } from './album-resource.js';
import { createHash, randomBytes } from 'node:crypto';
import dns from 'node:dns/promises';
import { mkdir, readFile, readdir, stat, unlink, writeFile } from 'node:fs/promises';
import net from 'node:net';
import { join } from 'node:path';
import {
  decodeImage,
  fetchPinnedResource,
  hasHttpProxy,
  hostAllowed,
  isPrivateAddress,
} from '@hentai-park/source-host';
import type { ImageDecrypt } from '@hentai-park/source-contract';
import { unwrapMediaResponse } from './hls-resource.js';

export interface InlineHls {
  manifest: string;
  keys: Record<string, string>;
}

export interface MediaGrant {
  playlist?: boolean;
  attachment?: MediaAttachment;
  source: string;
  resourceKey: string;
  sessionId?: string;
  url: string;
  resources: string[];
  domains: string[];
  scope?: 'session';
  expiresAt: number;
  revokedAt?: number;
  hls?: InlineHls;
  image?: boolean;
  imageDecrypt?: ImageDecrypt;
  inlineImage?: { mime: string; bytes: Uint8Array };
  inlineCaption?: string;
  fetchResource?: (
    url: string,
    options: { signal?: AbortSignal; range?: string; method?: 'GET' | 'HEAD' },
  ) => Promise<Response>;
  resolve?: (signal?: AbortSignal) => Promise<Omit<MediaGrant, 'expiresAt' | 'resources'>>;
}

export interface MediaFetch {
  status: number;
  headers: Headers;
  body: ReadableStream<Uint8Array> | null;
  signal?: AbortSignal;
}

const MIME_TO_CODE: Record<string, number> = {
  'image/jpeg': 1,
  'image/png': 2,
  'image/webp': 3,
  'image/gif': 4,
};
const CODE_TO_MIME: Record<number, string> = {
  1: 'image/jpeg',
  2: 'image/png',
  3: 'image/webp',
  4: 'image/gif',
};
// 详情页预取走链上限：并行暖的子清单条数；首片组（KEY/MAP/首个分片）合计条数
const PREWARM_MAX_PLAYLISTS = 6;
const PREWARM_MAX_HEADS = 3;

export class MediaProxy {
  imageConcurrency = () => 16;
  private imageActive = 0;
  private readonly hostActive = new Map<string, number>();
  private readonly imageWaiters = new Set<() => void>();

  private async imageSlot(hostKey: string, signal?: AbortSignal) {
    const perHostMax = Math.max(4, Math.ceil(this.imageConcurrency() / 2));
    while (this.imageActive >= this.imageConcurrency() || (this.hostActive.get(hostKey) ?? 0) >= perHostMax) {
      await new Promise<void>((resolve, reject) => {
        const done = () => {
          this.imageWaiters.delete(done);
          signal?.removeEventListener('abort', cancel);
          resolve();
        };
        const cancel = () => {
          this.imageWaiters.delete(done);
          signal?.removeEventListener('abort', cancel);
          reject(signal?.reason);
        };
        this.imageWaiters.add(done);
        signal?.addEventListener('abort', cancel, { once: true });
        if (signal?.aborted) cancel();
      });
    }
    signal?.throwIfAborted();
    this.imageActive++;
    this.hostActive.set(hostKey, (this.hostActive.get(hostKey) ?? 0) + 1);
    return () => {
      this.imageActive--;
      const next = (this.hostActive.get(hostKey) ?? 1) - 1;
      if (next <= 0) this.hostActive.delete(hostKey);
      else this.hostActive.set(hostKey, next);
      for (const wake of [...this.imageWaiters]) wake();
    };
  }

  private readonly controllers = new Map<string, AbortController>();
  private readonly sessionEpochs = new Map<string, number>();
  private readonly sourceEpochs = new Map<string, number>();
  private readonly grants = new Map<string, MediaGrant>();
  private readonly resourceSets = new Map<string, Set<string>>();
  private readonly playlists = new Map<string, Set<string>>();
  private readonly resourceIds = new Map<string, Map<string, string>>();
  private readonly urlToResourceId = new Map<string, Map<string, string>>();
  private readonly fetchImpl: typeof fetch;
  private readonly now: () => number;
  private readonly lookup: typeof dns.lookup;
  private readonly validated = new Map<string, number>();
  private readonly validationLifetime = 60_000;

  // Working memory + disk LRU image cache + singleflight deduplication
  private readonly imageCache = new Map<string, { bytes: Buffer; mime: string; etag: string; expires: number; used: number }>();
  private imageCacheBytes = 0;
  private readonly imageCacheMaxBytes = 96 * 1024 * 1024;
  private readonly imageCacheLifetime = 3_600_000;
  private readonly inflightImages = new Map<string, Promise<{ bytes: Buffer; mime: string; etag: string }>>();
  private diskCacheDir?: string;
  private diskCacheLimitBytes: () => number = () => 512 * 1024 * 1024;
  private diskWritesSincePrune = 0;

  // MP4 ByteRangeCache for fast moov/head probes without duplicate upstream connections
  private readonly rangeCache = new Map<string, { status: number; headers: Array<[string, string]>; bytes: Buffer; used: number; expires: number }>();
  private rangeCacheBytes = 0;
  private readonly rangeCacheMaxBytes = 32 * 1024 * 1024;

  // HLS/MP4 分片旁路缓存（tee 流式回填）：回拖、重试与下一集预取免回源。键 = source|上游URL
  private readonly segmentCache = new Map<string, { status: number; headers: Array<[string, string]>; bytes: Buffer; used: number; expires: number }>();
  private segmentCacheBytes = 0;
  private readonly segmentCacheMaxBytes = 96 * 1024 * 1024;

  // 播放列表上游原文缓存：改写输出内嵌授权链资源 ID，不能缓存输出；命中后按请求方 token 重跑改写保证映射一致。
  // 原文与 token 无关，按 source|上游URL 共享，预取与切集后的新 token 也能命中。
  // long=master 或 VOD 清单：新鲜期内可回源前早退（清单旁路缓存）；直播媒体清单只免 body 重复读取
  private readonly playlistCache = new Map<string, { text: string; base: string; expires: number; long: boolean }>();

  // Transparent refresh lock per token
  private readonly refreshingTokens = new Map<string, Promise<boolean>>();

  constructor(fetchImpl: typeof fetch = fetch, now = () => Date.now(), lookup: typeof dns.lookup = dns.lookup) {
    this.fetchImpl = fetchImpl;
    this.now = now;
    this.lookup = lookup;
  }

  configureDiskCache(directory: string, limitBytes?: () => number) {
    this.diskCacheDir = directory;
    if (limitBytes) this.diskCacheLimitBytes = limitBytes;
  }

  private async readDiskImage(cacheKey: string): Promise<{ bytes: Buffer; mime: string; etag: string } | undefined> {
    if (!this.diskCacheDir) return undefined;
    const hash = createHash('sha256').update(cacheKey).digest('hex');
    const file = join(this.diskCacheDir, `${hash}.img`);
    try {
      const raw = await readFile(file);
      if (raw.length < 2) return undefined;
      const mime = CODE_TO_MIME[raw[0]!];
      if (!mime) return undefined;
      const bytes = raw.subarray(1);
      const etag = `"${hash.slice(0, 24)}"`;
      return { bytes, mime, etag };
    } catch {
      return undefined;
    }
  }

  private writeDiskImage(cacheKey: string, bytes: Buffer, mime: string) {
    if (!this.diskCacheDir || bytes.length > 8 * 1024 * 1024) return;
    const code = MIME_TO_CODE[mime];
    if (!code) return;
    const dir = this.diskCacheDir;
    const hash = createHash('sha256').update(cacheKey).digest('hex');
    const file = join(dir, `${hash}.img`);
    void (async () => {
      try {
        await mkdir(dir, { recursive: true });
        const payload = Buffer.allocUnsafe(1 + bytes.length);
        payload[0] = code;
        bytes.copy(payload, 1);
        await writeFile(file, payload);
        if (++this.diskWritesSincePrune >= 64) {
          this.diskWritesSincePrune = 0;
          await this.pruneDiskCache();
        }
      } catch {
        // Best-effort disk cache
      }
    })();
  }

  private async pruneDiskCache() {
    if (!this.diskCacheDir) return;
    const limit = Math.max(0, Math.floor(this.diskCacheLimitBytes() * 0.5));
    if (limit <= 0) return;
    try {
      const names = await readdir(this.diskCacheDir);
      const entries: Array<{ path: string; size: number; mtimeMs: number }> = [];
      let total = 0;
      for (const name of names) {
        if (!name.endsWith('.img')) continue;
        const path = join(this.diskCacheDir, name);
        const info = await stat(path).catch(() => null);
        if (!info) continue;
        total += info.size;
        entries.push({ path, size: info.size, mtimeMs: info.mtimeMs });
      }
      if (total <= limit) return;
      entries.sort((a, b) => a.mtimeMs - b.mtimeMs);
      for (const entry of entries) {
        if (total <= limit * 0.8) break;
        await unlink(entry.path).catch(() => {});
        total -= entry.size;
      }
    } catch {
      // Ignore prune errors
    }
  }

  private storeMemoryImage(cacheKey: string, bytes: Buffer, mime: string, etag: string) {
    if (bytes.length > 6 * 1024 * 1024) return;
    const existing = this.imageCache.get(cacheKey);
    if (existing) {
      this.imageCacheBytes -= existing.bytes.length;
      this.imageCache.delete(cacheKey);
    }
    while (this.imageCache.size > 0 && (this.imageCacheBytes + bytes.length > this.imageCacheMaxBytes || this.imageCache.size >= 256)) {
      const oldestKey = this.imageCache.keys().next().value;
      if (!oldestKey) break;
      const removed = this.imageCache.get(oldestKey);
      if (removed) this.imageCacheBytes -= removed.bytes.length;
      this.imageCache.delete(oldestKey);
    }
    this.imageCache.set(cacheKey, {
      bytes: Buffer.from(bytes),
      mime,
      etag,
      expires: this.now() + this.imageCacheLifetime,
      used: this.now(),
    });
    this.imageCacheBytes += bytes.length;
  }

  private getMemoryImage(cacheKey: string) {
    const hit = this.imageCache.get(cacheKey);
    if (!hit) return undefined;
    if (hit.expires <= this.now()) {
      this.imageCacheBytes -= hit.bytes.length;
      this.imageCache.delete(cacheKey);
      return undefined;
    }
    // Refresh insertion order for O(1) LRU
    this.imageCache.delete(cacheKey);
    hit.used = this.now();
    this.imageCache.set(cacheKey, hit);
    return hit;
  }

  private async validate(input: string, domains: string[] | undefined, allowPort = false) {
    const blocked = (reason: string) =>
      Object.assign(new Error('media upstream is blocked'), {
        statusCode: 403,
        code: 'MEDIA_SOURCE_BLOCKED',
        publicError: true,
        causeCategory: 'source',
        retryable: false,
        details: { reason },
      });
    let u: URL;
    try {
      u = new URL(input);
    } catch {
      throw blocked('URL_INVALID');
    }
    if (
      u.protocol !== 'https:' ||
      u.username ||
      u.password ||
      (!allowPort && Boolean(u.port)) ||
      (domains !== undefined && !hostAllowed(u.hostname, domains))
    ) {
      throw blocked('URL_POLICY');
    }
    const policy = JSON.stringify([u.protocol, u.hostname, u.port, allowPort, domains?.slice().sort() ?? null]);
    const cachedExpires = this.validated.get(policy);
    if (cachedExpires !== undefined && cachedExpires > this.now()) return u;
    if (hasHttpProxy() && this.lookup === dns.lookup) {
      if (net.isIP(u.hostname) && isPrivateAddress(u.hostname)) throw blocked('DNS_PRIVATE');
    } else {
      const records = await this.lookup(u.hostname, { all: true });
      if (!records.length || records.some((r) => isPrivateAddress(r.address))) throw blocked('DNS_PRIVATE');
    }
    this.validated.set(policy, this.now() + this.validationLifetime);
    if (this.validated.size > 4096) {
      const cutoff = this.now();
      for (const [key, expires] of this.validated) if (expires <= cutoff) this.validated.delete(key);
    }
    return u;
  }

  async issue(input: Omit<MediaGrant, 'expiresAt' | 'resources'> & { resources?: string[]; ttlMs?: number }) {
    const epoch = input.sessionId ? (this.sessionEpochs.get(input.sessionId) ?? 0) : 0;
    const sourceEpoch = this.sourceEpochs.get(input.source) ?? 0;
    if (input.hls) {
      if (
        typeof input.hls.manifest !== 'string' ||
        Buffer.byteLength(input.hls.manifest) > 2_000_000 ||
        !input.hls.keys ||
        Object.keys(input.hls.keys).length > 32
      ) {
        throw Object.assign(new Error('invalid inline HLS'), { statusCode: 400 });
      }
      for (const [url, key] of Object.entries(input.hls.keys)) {
        await this.validate(url, input.scope === 'session' || input.image ? undefined : input.domains);
        if (typeof key !== 'string' || Buffer.from(key, 'base64').length !== 16) {
          throw Object.assign(new Error('invalid HLS key'), { statusCode: 400 });
        }
      }
    }
    const urls = [...new Set([input.url, ...(input.resources ?? [])])];
    const resources: string[] = [];
    for (const resource of urls) {
      resources.push(
        input.attachment || input.inlineImage || input.inlineCaption !== undefined
          ? 'inline'
          : (
              await this.validate(
                resource,
                input.scope === 'session' || input.image ? undefined : input.domains,
                input.image === true,
              )
            ).toString(),
      );
    }
    if (
      input.inlineImage &&
      (!['image/png', 'image/jpeg', 'image/gif', 'image/webp'].includes(input.inlineImage.mime) ||
        input.inlineImage.bytes.length > 512 * 1024)
    ) {
      throw Object.assign(new Error('invalid inline image'), { statusCode: 400 });
    }
    if (
      (this.sourceEpochs.get(input.source) ?? 0) !== sourceEpoch ||
      (input.sessionId && (this.sessionEpochs.get(input.sessionId) ?? 0) !== epoch)
    ) {
      throw Object.assign(new Error('media session was revoked'), {
        code: 'CANCELLED',
        statusCode: 499,
        publicError: true,
      });
    }
    const url = resources[0]!;
    const token = randomBytes(32).toString('base64url');
    const defaultTtl = input.image ? 1_800_000 : 7_200_000;
    const expiresAt = this.now() + Math.min(Math.max(input.ttlMs ?? defaultTtl, 1_000), 14_400_000);
    this.purgeExpired();
    this.grants.set(token, { ...input, url, resources, expiresAt });
    this.resourceSets.set(token, new Set(resources));
    this.controllers.set(token, new AbortController());
    this.resourceIds.set(token, new Map());
    this.urlToResourceId.set(token, new Map());
    this.playlists.set(token, new Set(input.playlist ? [url] : []));
    return { token, expiresAt };
  }

  close() {
    for (const token of this.grants.keys()) this.revoke(token);
  }

  async renew(token: string, sessionId: string, signal?: AbortSignal) {
    const grant = this.grants.get(token);
    if (!grant || grant.sessionId !== sessionId || grant.revokedAt || grant.expiresAt <= this.now()) {
      throw Object.assign(new Error('media token expired'), {
        code: 'NOT_FOUND',
        statusCode: 404,
        publicError: true,
      });
    }
    // Keepalive without re-scraping upstream `videos()`: upstream URL refresh is handled transparently
    // on 401/403/410 inside fetchContent so `<video>` / `hls.js` never tears down mid-playback!
    const nextExpires = this.now() + (grant.image ? 1_800_000 : 7_200_000);
    grant.expiresAt = Math.max(grant.expiresAt, nextExpires);
    if (!this.controllers.has(token)) this.controllers.set(token, new AbortController());
    signal?.throwIfAborted();
    return { token, expiresAt: grant.expiresAt, changed: false };
  }

  private async tryTransparentRefresh(token: string, grant: MediaGrant, signal?: AbortSignal): Promise<boolean> {
    if (!grant.resolve) return false;
    const existing = this.refreshingTokens.get(token);
    if (existing) return existing;
    const action = (async () => {
      try {
        const next = await grant.resolve!(signal);
        if (this.grants.get(token) !== grant) return false;
        if (next.source !== grant.source || next.resourceKey !== grant.resourceKey || next.sessionId !== grant.sessionId) {
          this.revokeResource(grant.source, grant.resourceKey);
          return false;
        }
        const canonical =
          next.attachment || next.inlineImage || next.inlineCaption !== undefined
            ? 'inline'
            : (
                await this.validate(
                  next.url,
                  next.scope === 'session' || next.image ? undefined : next.domains,
                  next.image === true,
                )
              ).toString();
        grant.url = canonical;
        grant.hls = next.hls;
        grant.fetchResource = next.fetchResource;
        grant.attachment = next.attachment;
        grant.expiresAt = Math.max(grant.expiresAt, this.now() + (grant.image ? 1_800_000 : 7_200_000));
        const set = this.resourceSets.get(token) ?? new Set(grant.resources);
        if (!set.has(canonical)) {
          set.add(canonical);
          grant.resources.push(canonical);
        }
        this.resourceSets.set(token, set);
        if (grant.playlist) this.playlists.get(token)?.add(canonical);
        return true;
      } catch (error) {
        if (['AUTH', 'CONFIG', 'BLOCKED', 'NOT_FOUND'].includes(String((error as { code?: string }).code))) {
          this.revokeResource(grant.source, grant.resourceKey);
        }
        return false;
      }
    })();
    this.refreshingTokens.set(token, action);
    try {
      return await action;
    } finally {
      this.refreshingTokens.delete(token);
    }
  }

  revoke(token: string) {
    this.controllers.get(token)?.abort();
    this.controllers.delete(token);
    this.grants.delete(token);
    this.resourceSets.delete(token);
    this.resourceIds.delete(token);
    this.urlToResourceId.delete(token);
    this.playlists.delete(token);
  }

  revokeSession(sessionId: string) {
    this.sessionEpochs.set(sessionId, (this.sessionEpochs.get(sessionId) ?? 0) + 1);
    for (const [token, grant] of this.grants) if (grant.sessionId === sessionId) this.revoke(token);
  }

  revokeResource(source: string, resourceKey: string) {
    for (const [token, grant] of this.grants) {
      if (grant.source === source && grant.resourceKey === resourceKey) this.revoke(token);
    }
  }

  revokeSource(source: string) {
    this.sourceEpochs.set(source, (this.sourceEpochs.get(source) ?? 0) + 1);
    for (const [token, grant] of this.grants) if (grant.source === source) this.revoke(token);
    for (const key of this.imageCache.keys()) {
      if (key.startsWith(`["${source}",`)) {
        const entry = this.imageCache.get(key);
        if (entry) this.imageCacheBytes -= entry.bytes.length;
        this.imageCache.delete(key);
      }
    }
    for (const key of this.segmentCache.keys()) {
      if (key.startsWith(`${source}|`)) {
        const entry = this.segmentCache.get(key);
        if (entry) this.segmentCacheBytes -= entry.bytes.length;
        this.segmentCache.delete(key);
      }
    }
    for (const key of this.playlistCache.keys()) {
      if (key.startsWith(`${source}|`)) this.playlistCache.delete(key);
    }
  }

  purgeExpired() {
    const now = this.now();
    for (const [token, grant] of this.grants) {
      if (grant.expiresAt <= now || grant.revokedAt) this.revoke(token);
    }
    for (const [key, entry] of this.rangeCache) {
      if (entry.expires <= now) {
        this.rangeCacheBytes -= entry.bytes.length;
        this.rangeCache.delete(key);
      }
    }
    for (const [key, entry] of this.segmentCache) {
      if (entry.expires <= now) {
        this.segmentCacheBytes -= entry.bytes.length;
        this.segmentCache.delete(key);
      }
    }
  }

  async fetch(
    token: string,
    headers: HeadersInit = {},
    method = 'GET',
    resourceId?: string,
    sessionId?: string,
    signal?: AbortSignal,
  ): Promise<MediaFetch> {
    const grantSignal = this.controllers.get(token)?.signal;
    const readSignal = signal && grantSignal ? AbortSignal.any([signal, grantSignal]) : (signal ?? grantSignal);
    const grant = this.grants.get(token);
    let hostKey = grant?.source ?? 'default';
    if (grant?.image && grant.url && grant.url !== 'inline') {
      try {
        hostKey = new URL(grant.url).hostname || hostKey;
      } catch {
        // fallback to source
      }
    }
    // Fast-path cache check before acquiring upstream concurrency slot!
    if (grant?.image && !grant.revokedAt && grant.expiresAt > this.now() && (!grant.sessionId || grant.sessionId === sessionId) && !resourceId && grant.url !== 'inline') {
      const cacheKey = JSON.stringify([grant.source, grant.url, grant.imageDecrypt ?? null]);
      const memHit = this.getMemoryImage(cacheKey);
      if (memHit) {
        return { ...this.serveCachedImage(memHit, new Headers(headers), method), signal: grantSignal };
      }
      const diskHit = await this.readDiskImage(cacheKey);
      if (diskHit) {
        this.storeMemoryImage(cacheKey, diskHit.bytes, diskHit.mime, diskHit.etag);
        return { ...this.serveCachedImage(diskHit, new Headers(headers), method), signal: grantSignal };
      }
    }

    const release = grant?.image ? await this.imageSlot(hostKey, readSignal) : undefined;
    try {
      const result = await this.fetchContent(token, headers, method, resourceId, sessionId, readSignal, false);
      return { ...result, signal: grantSignal };
    } finally {
      release?.();
    }
  }

  // 详情页预取走链：作品详情打开后由 catalog 触发，后台把变体清单与首片填进旁路缓存
  // （playlistCache/segmentCache 键=源|上游URL 跨 token 共享），观看页挂载时 hls.js 的对应请求直接命中，
  // 冷启动首帧少 1~2 个出口往返。全部请求复用 fetchContent——授权链、清单改写、信封解包、tee 回填
  // 与真实播放请求语义一致；任一步失败静默放弃（观看页按现状逐段回源）。
  // 返回 master 首个视频变体的 RESOLUTION 比例（未声明时缺省），供观看页载荷在播放前摆框
  async prewarm(token: string, signal?: AbortSignal): Promise<{ ratio?: number } | undefined> {
    const grant = this.grants.get(token);
    if (!grant || grant.revokedAt || grant.expiresAt <= this.now() || !grant.playlist || grant.image || grant.attachment) return;
    if (signal?.aborted) return undefined;
    const sessionId = grant.sessionId;
    const read = async (resourceId?: string): Promise<string> => {
      const response = await this.fetch(token, {}, 'GET', resourceId, sessionId, signal);
      if (response.status !== 200) {
        await response.body?.cancel().catch(() => {});
        return '';
      }
      const body = response.body;
      return body ? await new Response(body).text() : '';
    };
    const resourceId = (line: string): string | undefined => {
      const prefix = `/api/v1/media/${token}?resource=`;
      const index = line.indexOf(prefix);
      const id = index >= 0 ? line.slice(index + prefix.length) : '';
      return /^[A-Za-z0-9_-]{1,128}$/.test(id) ? id : undefined;
    };
    // master：Inline HLS 内存直出或回源；清单改写分支注册全部子资源 ID 并填 playlistCache
    const master = await read().catch(() => '');
    if (!master.includes('#EXTM3U') || this.grants.get(token) !== grant) return;
    // 首个视频变体的 RESOLUTION（WIDTHxHEIGHT，改写保留属性原文）：播放前初始框比例的依据
    let ratio: number | undefined;
    for (const line of master.split(/\r?\n/)) {
      if (!line.startsWith('#EXT-X-STREAM-INF:')) continue;
      const match = /RESOLUTION=(\d+)x(\d+)/.exec(line);
      if (match) {
        const width = Number(match[1]);
        const height = Number(match[2]);
        if (width > 0 && height > 0) ratio = width / height;
      }
      break;
    }
    // 收集子清单资源 ID：变体行（#EXT-X-STREAM-INF 后首个非注释行）与音声轨/I-FRAME 的 URI 属性，
    // 扫描语义与改写分支一致（含 URI 的注释行不打断变体标记）
    const children: Array<{ id: string; video: boolean }> = [];
    let nextPlaylist = false;
    for (const line of master.split(/\r?\n/)) {
      if (!line || (line.startsWith('#') && !line.includes('URI="'))) {
        if (line.startsWith('#EXT-X-STREAM-INF:')) nextPlaylist = true;
        continue;
      }
      if (line.startsWith('#')) {
        if (!/^#EXT-X-(?:MEDIA|I-FRAME-STREAM-INF):/.test(line)) continue;
        const match = /URI="([^"]+)"/.exec(line);
        const id = match?.[1] ? resourceId(match[1]) : undefined;
        if (id && !children.some((child) => child.id === id)) children.push({ id, video: false });
        continue;
      }
      if (nextPlaylist) {
        const id = resourceId(line.trim());
        if (id && !children.some((child) => child.id === id)) children.push({ id, video: true });
      }
      nextPlaylist = false;
      if (children.length >= PREWARM_MAX_PLAYLISTS) break;
    }
    if (!children.length || this.grants.get(token) !== grant) return;
    // 并行暖全部子清单（音声轨/I-FRAME 只暖清单不暖分片）；首个视频变体再暖 KEY/MAP 与首个分片
    const variants = await Promise.all(children.map((child) => read(child.id).catch(() => '')));
    const firstVideo = children.findIndex((child) => child.video);
    const first = (firstVideo >= 0 ? variants[firstVideo] : variants.find((text) => text.includes('#EXTM3U'))) ?? '';
    if (!first.includes('#EXTM3U') || this.grants.get(token) !== grant) return;
    const heads: string[] = [];
    for (const line of first.split(/\r?\n/)) {
      if (!line) continue;
      if (line.startsWith('#')) {
        if (/^#EXT-X-(?:KEY|MAP):/.test(line)) {
          const match = /URI="([^"]+)"/.exec(line);
          const id = match?.[1] ? resourceId(match[1]) : undefined;
          if (id && !heads.includes(id)) heads.push(id);
        }
        continue;
      }
      const id = resourceId(line.trim());
      if (id && !heads.includes(id)) heads.push(id);
      break;
    }
    await Promise.all(
      heads.slice(0, PREWARM_MAX_HEADS).map(async (id) => {
        const response = await this.fetch(token, {}, 'GET', id, sessionId, signal).catch(() => undefined);
        await response?.body?.cancel().catch(() => {});
      }),
    );
    return { ratio };
  }

  private serveCachedImage(
    cached: { bytes: Buffer; mime: string; etag: string },
    requestHeaders: Headers,
    method: string,
  ): MediaFetch {
    const outHeaders = new Headers({
      'content-type': cached.mime,
      'cache-control': 'private, max-age=3600',
      etag: cached.etag,
    });
    if (!requestHeaders.get('range') && requestHeaders.get('if-none-match') === cached.etag) {
      outHeaders.set('accept-ranges', 'bytes');
      return { status: 304, headers: outHeaders, body: null };
    }
    return this.serveBytes(cached.bytes, outHeaders, requestHeaders.get('range'), method);
  }

  // 按给定字节串统一裁决 200/206/416——改写后的清单字节与缓存字节共用同一套 Range 语义
  private serveBytes(bytes: Uint8Array, outHeaders: Headers, range: string | null, method: string): MediaFetch {
    outHeaders.set('accept-ranges', 'bytes');
    outHeaders.set('content-length', String(bytes.length));
    let status = 200;
    let body = bytes;
    if (range && method !== 'HEAD') {
      const match = /^bytes=(\d*)-(\d*)$/.exec(range);
      const start = match?.[1] ? Number(match[1]) : match?.[2] ? Math.max(0, bytes.length - Number(match[2])) : NaN;
      const end = match?.[1] && match[2] ? Math.min(bytes.length - 1, Number(match[2])) : bytes.length - 1;
      if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || start >= bytes.length || end < start) {
        outHeaders.set('content-range', `bytes */${bytes.length}`);
        outHeaders.set('content-length', '0');
        return { status: 416, headers: outHeaders, body: null };
      }
      body = bytes.subarray(start, end + 1);
      status = 206;
      outHeaders.set('content-range', `bytes ${start}-${end}/${bytes.length}`);
      outHeaders.set('content-length', String(body.length));
    }
    return {
      status,
      headers: outHeaders,
      body:
        method === 'HEAD'
          ? null
          : new ReadableStream({
              start(controller) {
                controller.enqueue(body);
                controller.close();
              },
            }),
    };
  }

  private async fetchContent(
    token: string,
    headers: HeadersInit = {},
    method = 'GET',
    resourceId?: string,
    sessionId?: string,
    signal?: AbortSignal,
    retried = false,
  ): Promise<MediaFetch> {
    const grant = this.grants.get(token);
    if (!grant || grant.revokedAt || grant.expiresAt <= this.now() || (grant.sessionId && grant.sessionId !== sessionId)) {
      throw Object.assign(new Error('media token expired'), { statusCode: 404 });
    }
    // Sliding TTL extension on active playback/read
    if (!grant.image) {
      grant.expiresAt = Math.max(grant.expiresAt, this.now() + 7_200_000);
    }

    const raw = resourceId ? this.resourceIds.get(token)?.get(resourceId) : grant.url;
    if (!raw) throw Object.assign(new Error('media resource is outside authorization chain'), { statusCode: 403 });
    const canonical =
      (grant.attachment || grant.inlineImage || grant.inlineCaption !== undefined) && raw === 'inline'
        ? 'inline'
        : (
            await this.validate(
              raw,
              grant.scope === 'session' || grant.image ? undefined : grant.domains,
              grant.image === true,
            )
          ).toString();
    const allowedSet = this.resourceSets.get(token);
    if (!(allowedSet ? allowedSet.has(canonical) : grant.resources.includes(canonical))) {
      throw Object.assign(new Error('media resource is outside authorization chain'), { statusCode: 403 });
    }

    const requestHeaders = new Headers(headers);
    const range = requestHeaders.get('range');

    // Image singleflight + memory/disk cache check
    if (grant.image && canonical !== 'inline' && !grant.attachment) {
      const cacheKey = JSON.stringify([grant.source, canonical, grant.imageDecrypt ?? null]);
      const memHit = this.getMemoryImage(cacheKey);
      if (memHit) return this.serveCachedImage(memHit, requestHeaders, method);

      let pending = this.inflightImages.get(cacheKey);
      if (!pending) {
        const fetchImageOnce = async (): Promise<{ bytes: Buffer; mime: string; etag: string }> => {
          const init: RequestInit = {
            method: 'GET',
            redirect: 'manual',
            signal: AbortSignal.any([
              AbortSignal.timeout(30_000),
              ...(this.controllers.has(token) ? [this.controllers.get(token)!.signal] : []),
            ]),
          };
          let response =
            this.fetchImpl !== fetch
              ? await this.fetchImpl(canonical, init)
              : grant.fetchResource
                ? await grant.fetchResource(canonical, { signal: init.signal ?? undefined, method: 'GET' })
                : await fetchPinnedResource(canonical, undefined, {
                    signal: init.signal ?? undefined,
                    method: 'GET',
                    allowPort: true,
                  });
          if ((response.status === 401 || response.status === 403 || response.status === 410) && !retried && !resourceId) {
            await response.body?.cancel().catch(() => {});
            if (await this.tryTransparentRefresh(token, grant, signal)) {
              const refreshedUrl = grant.url;
              response =
                this.fetchImpl !== fetch
                  ? await this.fetchImpl(refreshedUrl, init)
                  : grant.fetchResource
                    ? await grant.fetchResource(refreshedUrl, { signal: init.signal ?? undefined, method: 'GET' })
                    : await fetchPinnedResource(refreshedUrl, undefined, {
                        signal: init.signal ?? undefined,
                        method: 'GET',
                        allowPort: true,
                      });
            }
          }
          if (response.status >= 300 && response.status < 400) {
            await response.body?.cancel().catch(() => {});
            throw Object.assign(new Error('media redirect blocked'), { statusCode: 502 });
          }
          if (!response.ok) {
            await response.body?.cancel().catch(() => {});
            throw Object.assign(new Error('Upstream media failed'), {
              statusCode: response.status,
              code: response.status === 401 || response.status === 403 ? 'AUTH' : response.status === 404 ? 'NOT_FOUND' : 'NETWORK',
              causeCategory: 'source',
              publicError: true,
              retryable: response.status >= 500 || response.status === 404,
            });
          }
          const reader = response.body?.getReader();
          const chunks: Uint8Array[] = [];
          let size = 0;
          try {
            if (reader) {
              for (;;) {
                const next = await reader.read();
                if (next.done) break;
                size += next.value.length;
                if (size > 20 * 1024 * 1024) throw Object.assign(new Error('image too large'), { statusCode: 502 });
                chunks.push(next.value);
              }
            }
          } finally {
            await reader?.cancel().catch(() => {});
          }
          const rawBytes = Buffer.concat(chunks);
          let bytes: Buffer;
          let mime: string;
          if (response.headers.get('x-hp-image-decoded') === '1' && !grant.imageDecrypt) {
            bytes = rawBytes;
            mime = response.headers.get('content-type') || 'image/jpeg';
          } else {
            try {
              const decoded = decodeImage(rawBytes, grant.imageDecrypt);
              bytes = Buffer.from(decoded.bytes);
              mime = decoded.mime;
            } catch (error) {
              throw Object.assign(error as Error, { statusCode: 502, publicError: true, causeCategory: 'source' });
            }
          }
          const etag = `"${createHash('sha256').update(cacheKey).digest('hex').slice(0, 24)}"`;
          this.storeMemoryImage(cacheKey, bytes, mime, etag);
          this.writeDiskImage(cacheKey, bytes, mime);
          return { bytes, mime, etag };
        };
        pending = fetchImageOnce().finally(() => this.inflightImages.delete(cacheKey));
        this.inflightImages.set(cacheKey, pending);
      }
      const resolved = await pending;
      signal?.throwIfAborted();
      return this.serveCachedImage(resolved, requestHeaders, method);
    }

    // MP4 ByteRangeCache lookup for small probe/moov ranges (<= 2 MiB)。playlist 标志是 grant 级的，
    // 不能拿来排除分片；按 URL 是否登记在播放列表集合判定
    const isPlaylistUrl = this.playlists.get(token)?.has(canonical) ?? false;
    // HLS 改写会变字节偏移：清单一律整单取回、禁止透传上游 Range（partial 文档不可当 manifest 解析）
    const playlistUrlKnown = isPlaylistUrl || /\.m3u8(?:\?|$)/i.test(canonical);
    const upstreamRange = grant.image || playlistUrlKnown ? undefined : (range ?? undefined);
    const rangeCacheKey = !grant.image && upstreamRange && method === 'GET' ? `${grant.source}|${canonical}|${upstreamRange}` : undefined;
    if (rangeCacheKey) {
      const hit = this.rangeCache.get(rangeCacheKey);
      if (hit && hit.expires > this.now()) {
        hit.used = this.now();
        return {
          status: hit.status,
          headers: new Headers(hit.headers),
          body: new ReadableStream({
            start(controller) {
              controller.enqueue(hit.bytes);
              controller.close();
            },
          }),
        };
      }
    }

    // 分片旁路缓存命中（无 Range 的完整分片）：免回源直接服务。
    // 注意不能再用 grant.playlist 排除——那对所有 HLS 授权恒为 true，会让缓存永不生效；
    // 清单响应本身走上方改写分支返回，这里只需排除登记在册的清单 URL
    const segmentKey =
      !grant.image && !grant.attachment && !isPlaylistUrl && !range && method === 'GET'
        ? `${grant.source}|${canonical}`
        : undefined;
    if (segmentKey) {
      const hit = this.segmentCache.get(segmentKey);
      if (hit && hit.expires > this.now()) {
        hit.used = this.now();
        return {
          status: hit.status,
          headers: new Headers([...hit.headers, ['cache-control', 'private, no-store']]),
          body: new ReadableStream({
            start(controller) {
              controller.enqueue(hit.bytes);
              controller.close();
            },
          }),
        };
      }
    }

    // 清单旁路缓存早退：master（含 STREAM-INF）与 VOD（含 ENDLIST）清单写入时标记 long，
    // 新鲜期内直接按缓存原文改写返回、不回源——详情页预取正是靠它让观看页挂载后的清单请求全部命中。
    // 直播媒体清单不标记不早退，保持逐次回源的跟随性；命中后按当前 token 重跑改写保证映射一致；
    // Range 请求同样命中——改写出口按重写后字节统一裁决 206/416
    if (isPlaylistUrl && method === 'GET' && !grant.image && !grant.attachment) {
      const cached = this.playlistCache.get(`${grant.source}|${canonical}`);
      if (cached && cached.long && cached.expires > this.now()) {
        return this.rewritePlaylist(
          token,
          grant,
          canonical,
          cached.text,
          cached.base,
          200,
          new Headers({ 'content-type': 'application/vnd.apple.mpegurl' }),
          requestHeaders.has('if-range') ? null : range,
          method,
        );
      }
    }

    const init: RequestInit = {
      method: grant.image ? 'GET' : method,
      redirect: 'manual',
      // 150s 只是兜底（此前 45s 会误杀慢源大分片）；真正的卡死检测是 source-host 的 30s socket 空闲超时
      signal: AbortSignal.any([
        AbortSignal.timeout(150_000),
        ...(signal ? [signal] : []),
        ...(this.controllers.has(token) ? [this.controllers.get(token)!.signal] : []),
      ]),
    };
    if (upstreamRange) init.headers = { range: upstreamRange };

    const inline =
      grant.inlineCaption !== undefined
        ? new Response(init.method === 'HEAD' ? null : grant.inlineCaption, {
            headers: { 'content-type': 'text/vtt; charset=utf-8' },
          })
        : grant.inlineImage
          ? new Response(init.method === 'HEAD' ? null : Buffer.from(grant.inlineImage.bytes), {
              headers: { 'content-type': grant.inlineImage.mime },
            })
          : grant.hls && canonical === grant.url
            ? new Response(init.method === 'HEAD' ? null : grant.hls.manifest, {
                headers: { 'content-type': 'application/vnd.apple.mpegurl' },
              })
            : grant.hls?.keys[canonical]
              ? new Response(init.method === 'HEAD' ? null : Buffer.from(grant.hls.keys[canonical]!, 'base64'), {
                  headers: { 'content-type': 'application/octet-stream' },
                })
              : undefined;

    const response = grant.attachment
      ? await grant.attachment.read({
          signal: init.signal ?? undefined,
          range: upstreamRange,
          method: init.method === 'HEAD' ? 'HEAD' : 'GET',
        })
      : inline ??
        (this.fetchImpl !== fetch
          ? await this.fetchImpl(canonical, init)
          : grant.fetchResource
            ? await grant.fetchResource(canonical, {
                signal: init.signal ?? undefined,
                range: upstreamRange,
                method: init.method === 'HEAD' ? 'HEAD' : 'GET',
              })
            : await fetchPinnedResource(canonical, grant.scope === 'session' || grant.image ? undefined : grant.domains, {
                signal: init.signal ?? undefined,
                headers: upstreamRange ? { range: upstreamRange } : undefined,
                method: init.method === 'HEAD' ? 'HEAD' : 'GET',
                allowPort: grant.image === true,
              }));

    if (response.status >= 300 && response.status < 400) {
      await response.body?.cancel().catch(() => {});
      throw Object.assign(new Error('media redirect blocked'), { statusCode: 502 });
    }

    if (!response.ok && response.status !== 416) {
      await response.body?.cancel().catch(() => {});
      if ((response.status === 401 || response.status === 403 || response.status === 410) && !retried && !resourceId) {
        if (await this.tryTransparentRefresh(token, grant, signal)) {
          return this.fetchContent(token, headers, method, resourceId, sessionId, signal, true);
        }
      }
      throw Object.assign(new Error('Upstream media failed'), {
        statusCode: response.status,
        code: response.status === 401 || response.status === 403 ? 'AUTH' : response.status === 404 ? 'NOT_FOUND' : 'NETWORK',
        causeCategory: 'source',
        publicError: true,
        retryable: response.status >= 500 || response.status === 404,
      });
    }

    if (grant.image && response.ok) {
      const reader = response.body?.getReader();
      const chunks: Uint8Array[] = [];
      let size = 0;
      try {
        if (reader) {
          for (;;) {
            const next = await reader.read();
            if (next.done) break;
            size += next.value.length;
            if (size > 20 * 1024 * 1024) throw Object.assign(new Error('image too large'), { statusCode: 502 });
            chunks.push(next.value);
          }
        }
      } finally {
        await reader?.cancel().catch(() => {});
      }
      let decoded: { bytes: Uint8Array; mime: string };
      try {
        decoded = decodeImage(Buffer.concat(chunks), grant.imageDecrypt);
      } catch (error) {
        throw Object.assign(error as Error, { statusCode: 502, publicError: true, causeCategory: 'source' });
      }
      const etag = `"${createHash('sha256').update(decoded.bytes).digest('hex').slice(0, 24)}"`;
      return this.serveCachedImage({ bytes: Buffer.from(decoded.bytes), mime: decoded.mime, etag }, requestHeaders, method);
    }

    // 无扩展名清单可能只在带 Range 的响应里才暴露 mpegurl 类型；一旦归类即登记，上游若回 206/416
    // 说明拿到的是部分文档——取消后整单重取（重取时 URL 已登记，upstreamRange 为空），绝不把片段当 manifest
    const isKnownPlaylist = playlistUrlKnown || /mpegurl/i.test(response.headers.get('content-type') ?? '');
    if (isKnownPlaylist) {
      this.playlists.get(token)?.add(canonical);
      if (response.status === 206 || response.status === 416) {
        await response.body?.cancel().catch(() => {});
        if (upstreamRange) return this.fetchContent(token, headers, method, resourceId, sessionId, signal, retried);
        throw Object.assign(new Error('incomplete upstream playlist'), { statusCode: 502 });
      }
    }
    const decodedResponse =
      method === 'HEAD'
        ? response
        : await unwrapMediaResponse(
            response,
            isKnownPlaylist ? 2_000_000 : 32 * 1024 * 1024,
            Boolean(resourceId && !isKnownPlaylist),
          );
    const type = (decodedResponse.headers.get('content-type') ?? '').replace(
      /^binary\/octet-stream\b/i,
      'application/octet-stream',
    );
    const playlist = isKnownPlaylist || /mpegurl/i.test(type) || /\.m3u8(?:\?|$)/i.test(canonical);
    if (
      response.ok &&
      !playlist &&
      !/^(?:image\/|video\/|audio\/|text\/vtt|application\/(?:vnd\.apple\.mpegurl|x-mpegurl|mp2t|mp4|dash\+xml|octet-stream))/i.test(
        type,
      )
    ) {
      await decodedResponse.body?.cancel();
      throw Object.assign(new Error('media content type blocked'), { statusCode: 502 });
    }
    const outHeaders = new Headers(decodedResponse.headers);
    if (type) outHeaders.set('content-type', type);
    outHeaders.set('cache-control', 'private, no-store');
    if (playlist) {
      outHeaders.set('content-type', 'application/vnd.apple.mpegurl');
      // 上游验证器不描述改写后的字节：清掉失效的 Range/缓存验证头，改写出口统一重填
      outHeaders.set('accept-ranges', 'bytes');
      for (const name of ['content-range', 'content-length', 'content-encoding', 'etag', 'last-modified']) {
        outHeaders.delete(name);
      }
    }

    if (method !== 'HEAD' && response.ok && playlist) {
      // 缓存上游原文：改写输出内嵌授权链资源 ID，命中后按当前 token 重跑改写保持映射一致。
      // VOD 清单（含 ENDLIST）内容不变可缓存 10 分钟供详情页预取命中；直播清单保持 30 秒防过期播放列表
      const playlistCacheKey = `${grant.source}|${canonical}`;
      const cachedPlaylist = this.playlistCache.get(playlistCacheKey);
      let playlistBase: string;
      let text: string;
      if (cachedPlaylist && cachedPlaylist.expires > this.now()) {
        // 命中：放弃本次已回源的 body 只消费缓存原文（新鲜期内的清单早退未命中时才会走到这里）
        await decodedResponse.body?.cancel().catch(() => {});
        this.playlistCache.delete(playlistCacheKey);
        this.playlistCache.set(playlistCacheKey, cachedPlaylist);
        playlistBase = cachedPlaylist.base;
        text = cachedPlaylist.text;
      } else {
        const reader = decodedResponse.body?.getReader();
        const chunks: Uint8Array[] = [];
        let size = 0;
        if (reader) {
          try {
            for (;;) {
              const next = await reader.read();
              if (next.done) break;
              size += next.value.length;
              if (size > 2_000_000) throw Object.assign(new Error('playlist too large'), { statusCode: 502 });
              chunks.push(next.value);
            }
          } finally {
            await reader.cancel().catch(() => {});
            reader.releaseLock();
          }
        }
        text = Buffer.concat(chunks).toString('utf8');
        if (!text.trimStart().startsWith('#EXTM3U') || text.length > 2_000_000) {
          throw Object.assign(new Error('playlist too large'), { statusCode: 502 });
        }
        playlistBase =
          this.fetchImpl === fetch && response.url
            ? (await this.validate(response.url, grant.scope === 'session' || grant.image ? undefined : grant.domains))
                .href
            : canonical;
        // master（含 STREAM-INF）与 VOD（含 ENDLIST）内容不变：缓存 10 分钟并标记 long 供早退命中；
        // 直播媒体清单保持 30 秒且不早退，防过期播放列表
        const longTtl = text.includes('#EXT-X-STREAM-INF') || text.includes('#EXT-X-ENDLIST');
        this.playlistCache.set(playlistCacheKey, {
          text,
          base: playlistBase,
          expires: this.now() + (longTtl ? 600_000 : 30_000),
          long: longTtl,
        });
        while (this.playlistCache.size > 64) {
          const oldest = this.playlistCache.keys().next().value;
          if (!oldest) break;
          this.playlistCache.delete(oldest);
        }
      }
      return this.rewritePlaylist(
        token,
        grant,
        canonical,
        text,
        playlistBase,
        response.status,
        outHeaders,
        requestHeaders.has('if-range') ? null : range,
        method,
      );
    }

    // Populate MP4 ByteRangeCache for bounded small Range responses (<= 2 MiB, e.g. moov atom probe)
    const contentLen = Number(outHeaders.get('content-length') ?? NaN);
    if (rangeCacheKey && response.status === 206 && Number.isFinite(contentLen) && contentLen > 0 && contentLen <= 2 * 1024 * 1024 && decodedResponse.body) {
      const reader = decodedResponse.body.getReader();
      const chunks: Uint8Array[] = [];
      let size = 0;
      try {
        for (;;) {
          const next = await reader.read();
          if (next.done) break;
          size += next.value.length;
          if (size > 2 * 1024 * 1024) break;
          chunks.push(next.value);
        }
      } finally {
        reader.releaseLock();
      }
      const bytes = Buffer.concat(chunks);
      if (bytes.length === contentLen) {
        while (this.rangeCache.size > 0 && (this.rangeCacheBytes + bytes.length > this.rangeCacheMaxBytes || this.rangeCache.size >= 64)) {
          const oldest = this.rangeCache.keys().next().value;
          if (!oldest) break;
          const prev = this.rangeCache.get(oldest);
          if (prev) this.rangeCacheBytes -= prev.bytes.length;
          this.rangeCache.delete(oldest);
        }
        this.rangeCache.set(rangeCacheKey, {
          status: response.status,
          headers: [...outHeaders.entries()],
          bytes,
          used: this.now(),
          expires: this.now() + 600_000,
        });
        this.rangeCacheBytes += bytes.length;
      }
      return {
        status: response.status,
        headers: outHeaders,
        body: new ReadableStream({
          start(controller) {
            controller.enqueue(bytes);
            controller.close();
          },
        }),
      };
    }

    // 分片旁路缓存回填：tee 上游流，客户端分支原速转发（不增加首字节延迟），后台分支聚合成缓存
    if (segmentKey && decodedResponse.body && response.status === 200) {
      const [client, cacheBranch] = decodedResponse.body.tee();
      void this.fillSegmentCache(segmentKey, cacheBranch, type);
      return { status: response.status, headers: outHeaders, body: client };
    }

    return { status: response.status, headers: outHeaders, body: decodedResponse.body };
  }

  // 清单改写：逐行把上游 URI 换成当前 token 的授权链资源 URL，登记子资源 ID 并填充资源集。
  // 回源后的清单分支与回源前的清单缓存早退共用本方法（早退的 status 恒为 200）。
  // range 已由调用方剥掉 If-Range（上游验证器不描述改写后字节）；出口 serveBytes 按重写后字节裁决 Range
  private async rewritePlaylist(
    token: string,
    grant: MediaGrant,
    canonical: string,
    text: string,
    playlistBase: string,
    status: number,
    outHeaders: Headers,
    range: string | null,
    method: string,
  ): Promise<MediaFetch> {
    const ids = this.resourceIds.get(token)!;
    const reverse = this.urlToResourceId.get(token)!;
    const resSet = this.resourceSets.get(token)!;

    const authorize = async (uri: string, childPlaylist = false) => {
      const url = (
        await this.validate(new URL(uri, playlistBase).toString(), grant.scope === 'session' ? undefined : grant.domains)
      ).toString();
      if (childPlaylist) this.playlists.get(token)?.add(url);
      let id = reverse.get(url);
      if (!id) {
        // Sliding resource window for long-running 24/7 live HLS streams
        if (grant.resources.length >= 25_000) {
          const evictCount = 5_000;
          for (let i = 1; i <= evictCount && grant.resources.length > 1; i++) {
            const evictedUrl = grant.resources.splice(1, 1)[0]!;
            if (this.playlists.get(token)?.has(evictedUrl)) {
              grant.resources.push(evictedUrl);
              continue;
            }
            resSet.delete(evictedUrl);
            const evictedId = reverse.get(evictedUrl);
            if (evictedId) {
              reverse.delete(evictedUrl);
              ids.delete(evictedId);
            }
          }
        }
        id = randomBytes(16).toString('base64url');
        ids.set(id, url);
        reverse.set(url, id);
        if (!resSet.has(url)) {
          resSet.add(url);
          grant.resources.push(url);
        }
      }
      return `/api/v1/media/${token}?resource=${id}`;
    };

    const lines: string[] = [];
    let nextPlaylist = false;
    for (const line of text.split(/\r?\n/)) {
      if (!line || (line.startsWith('#') && !line.includes('URI="'))) {
        if (line.startsWith('#EXT-X-STREAM-INF:')) nextPlaylist = true;
        lines.push(line);
        continue;
      }
      if (line.startsWith('#')) {
        let rewritten = line;
        for (const match of line.matchAll(/URI="([^"]+)"/g)) {
          rewritten = rewritten.replace(
            match[0],
            `URI="${await authorize(match[1]!, /^#EXT-X-(?:MEDIA|I-FRAME-STREAM-INF):/.test(line))}"`,
          );
        }
        lines.push(rewritten);
      } else {
        lines.push(await authorize(line.trim(), nextPlaylist));
        nextPlaylist = false;
      }
    }
    const body = new TextEncoder().encode(lines.join('\n'));
    outHeaders.set('content-type', 'application/vnd.apple.mpegurl');
    return this.serveBytes(body, outHeaders, range, method);
  }

  private async fillSegmentCache(key: string, stream: ReadableStream<Uint8Array>, contentType: string): Promise<void> {
    const reader = stream.getReader();
    const chunks: Buffer[] = [];
    try {
      let size = 0;
      for (;;) {
        const next = await reader.read();
        if (next.done) break;
        size += next.value.length;
        if (size > 16 * 1024 * 1024) return;
        chunks.push(Buffer.from(next.value));
      }
    } catch {
      return; // 上游中断或授权撤销：不缓存半截分片
    } finally {
      await reader.cancel().catch(() => {});
    }
    const bytes = Buffer.concat(chunks);
    if (!bytes.length) return;
    const existing = this.segmentCache.get(key);
    if (existing) {
      this.segmentCacheBytes -= existing.bytes.length;
      this.segmentCache.delete(key);
    }
    while (
      this.segmentCache.size > 0 &&
      (this.segmentCacheBytes + bytes.length > this.segmentCacheMaxBytes || this.segmentCache.size >= 128)
    ) {
      const oldest = this.segmentCache.keys().next().value;
      if (!oldest) break;
      const prev = this.segmentCache.get(oldest);
      if (prev) this.segmentCacheBytes -= prev.bytes.length;
      this.segmentCache.delete(oldest);
    }
    this.segmentCache.set(key, {
      status: 200,
      headers: [['content-type', contentType]],
      bytes,
      used: this.now(),
      expires: this.now() + 600_000,
    });
    this.segmentCacheBytes += bytes.length;
  }
}
