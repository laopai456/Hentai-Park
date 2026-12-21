// 源可达性状态：复用 discovery 结果判定“无法访问”，灰置各源选择入口。
// 判定只看请求结果（ready / 错误码），不读任何站点内容；登录、限流等门槛态不算无法访问。
import { useSyncExternalStore } from 'react';
import { api, ApiError } from './api.js';
import { isLoginCode, isUnreachableCode, judgeProbeOutcome, supportsDiscovery, type SiteReachability } from './site-reachability-rule.js';

export { isUnreachableCode, judgeProbeOutcome, supportsDiscovery };
export type { SiteReachability };

const STORE_KEY = 'hp:reachability:v1';
const TTL_MS = 30 * 60 * 1000;
// 失败记录过期更快：站点恢复后灰置随下一次补测自动解除，不必陪跑满 30 分钟。
const FAILED_TTL_MS = 5 * 60 * 1000;
// 探测超时给到 15 秒：晚高峰站点响应变慢，8 秒会把"慢但能用"超时误判成无法访问。
// 测速排序（site-speed.ts）复用同一常量，避免排名扫描拖太久。
export const PROBE_TIMEOUT_MS = 15000;
const PROBE_CONCURRENCY = 6;
// 后台整站补测的最小间隔：stale 过滤只补测已过期的源，扫描本身足够便宜，可放宽节流。
const ENSURE_MIN_INTERVAL_MS = 60 * 1000;

const store = new Map<string, SiteReachability>();
let version = 0;
const listeners = new Set<() => void>();
let hydrated = false;

const emit = () => { version += 1; for (const listener of listeners) listener(); };

function load() {
  if (hydrated) return;
  hydrated = true;
  try {
    const raw = window.localStorage.getItem(STORE_KEY);
    if (!raw) return;
    for (const [key, value] of JSON.parse(raw) as Array<[string, SiteReachability]>) {
      if (value && (value.state === 'ready' || value.state === 'failed') && typeof value.at === 'number') {
        store.set(key, value);
      }
    }
  } catch { /* 损坏的缓存按未探测处理 */ }
}

function persist() {
  try {
    window.localStorage.setItem(STORE_KEY, JSON.stringify([...store.entries()]));
  } catch { /* 配额或隐私模式失败时仅在内存保留 */ }
}

/** 合并记录探测结果；同源新结果覆盖旧结果并整体落盘。 */
export function recordReachability(entries: Iterable<readonly [string, SiteReachability]>) {
  load();
  let changed = false;
  for (const [key, value] of entries) {
    const previous = store.get(key);
    if (previous?.at === value.at && previous.state === value.state) continue;
    store.set(key, value);
    changed = true;
  }
  if (changed) { persist(); emit(); }
}

export function subscribeReachability(listener: () => void) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

/** 未探测或已过期的源没有可用状态；失败记录比成功记录过期更快。 */
function isExpired(entry: SiteReachability, now: number): boolean {
  return now - entry.at > (entry.state === 'failed' ? FAILED_TTL_MS : TTL_MS);
}

export function reachabilityOf(source: string): SiteReachability | undefined {
  load();
  const entry = store.get(source);
  if (!entry || isExpired(entry, Date.now())) return undefined;
  return entry;
}

export function isSourceUnreachable(source: string): boolean {
  const entry = reachabilityOf(source);
  return entry?.state === 'failed' && isUnreachableCode(entry.code);
}

/** 登录类失败：同样灰置，但提示文案用「需要登录」。 */
export function isSourceLoginBlocked(source: string): boolean {
  const entry = reachabilityOf(source);
  return entry?.state === 'failed' && isLoginCode(entry.code);
}

/** React 订阅：任何记录、过期不触发重渲染，仅新结果触发。 */
export function useSiteReachabilityVersion(): number {
  return useSyncExternalStore(subscribeReachability, () => version);
}

/** 单次探测请求：一次 limit:1 的 discovery，失败时错误码来自 ApiError 或合成的 NETWORK。 */
async function attemptDiscovery(source: string, signal?: AbortSignal): Promise<{ ok: boolean; code?: string }> {
  try {
    const response = await api.discovery(
      { source, refresh: true, limit: 1 },
      signal ? AbortSignal.any([signal, AbortSignal.timeout(PROBE_TIMEOUT_MS)]) : AbortSignal.timeout(PROBE_TIMEOUT_MS),
    );
    const row = response.sources.find((item) => item.source === source);
    return { ok: row?.status === 'ready', code: row?.code };
  } catch (reason) {
    if (signal?.aborted) throw reason;
    return { ok: false, code: reason instanceof ApiError ? reason.code : 'NETWORK' };
  }
}

/**
 * 单源探测：会灰置的失败（超时/网络/未知码）先原地确认重试一次，两次都失败才记录，
 * 避免单次瞬断或晚高峰抖动误灰；门槛类与登录类失败不重试直接判定（重试也不会改变结论）。
 */
export async function probeSource(source: string, signal?: AbortSignal): Promise<SiteReachability> {
  const started = Date.now();
  let outcome = await attemptDiscovery(source, signal);
  if (!outcome.ok && !signal?.aborted && isUnreachableCode(outcome.code) && !isLoginCode(outcome.code)) {
    outcome = await attemptDiscovery(source, signal);
  }
  const entry = judgeProbeOutcome(outcome, started);
  recordReachability([[source, entry]]);
  return entry;
}

// 后台整站探测的单飞控制：发现页挂载时补齐过期/缺失的源，避免每次导航重复探测。
let ensureController: AbortController | null = null;
let lastEnsuredAt = 0;

export async function ensureFreshReachability(
  sources: string[],
  options: { force?: boolean; onProgress?: (done: number, total: number) => void } = {},
): Promise<void> {
  load();
  const now = Date.now();
  const stale = options.force
    ? [...new Set(sources)]
    : sources.filter((source) => {
        const entry = store.get(source);
        return !entry || isExpired(entry, now);
      });
  if (!stale.length) return;
  if (options.force) { ensureController?.abort(); ensureController = null; }
  else if (ensureController || now - lastEnsuredAt < ENSURE_MIN_INTERVAL_MS) return;
  lastEnsuredAt = now;
  const controller = new AbortController();
  ensureController = controller;
  const queue = stale.values();
  const total = stale.length;
  let done = 0;
  const worker = async () => {
    for (const source of queue) {
      if (controller.signal.aborted) return;
      try { await probeSource(source, controller.signal); } catch { /* 单源失败不拖垮其他源 */ }
      done += 1;
      options.onProgress?.(done, total);
    }
  };
  try { await Promise.all(Array.from({ length: Math.min(PROBE_CONCURRENCY, stale.length) }, worker)); }
  finally { if (ensureController === controller) ensureController = null; }
}

export function abortReachabilityProbe() {
  ensureController?.abort();
  ensureController = null;
}
