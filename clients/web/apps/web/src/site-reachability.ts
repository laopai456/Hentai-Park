// 源可达性状态：复用 discovery 结果判定“无法访问”，灰置各源选择入口。
// 判定只看请求结果（ready / 错误码），不读任何站点内容；登录、限流等门槛态不算无法访问。
import { useSyncExternalStore } from 'react';
import { api, ApiError } from './api.js';
import { isLoginCode, isUnreachableCode, judgeProbeOutcome, type SiteReachability } from './site-reachability-rule.js';

export { isUnreachableCode, judgeProbeOutcome };
export type { SiteReachability };

const STORE_KEY = 'hp:reachability:v1';
const TTL_MS = 30 * 60 * 1000;
// 探测超时与单源探测并发，均与测速排序（site-speed.ts）保持一致。
const PROBE_TIMEOUT_MS = 8000;
const PROBE_CONCURRENCY = 6;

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

/** 未探测或已过期的源没有可用状态。 */
export function reachabilityOf(source: string): SiteReachability | undefined {
  load();
  const entry = store.get(source);
  if (!entry || Date.now() - entry.at > TTL_MS) return undefined;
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

/** 单源探测：一次 limit:1 的 discovery，失败时错误码来自 ApiError 或合成的 NETWORK。 */
export async function probeSource(source: string, signal?: AbortSignal): Promise<SiteReachability> {
  const started = Date.now();
  let ok = false;
  let code: string | undefined;
  try {
    const response = await api.discovery(
      { source, refresh: true, limit: 1 },
      signal ? AbortSignal.any([signal, AbortSignal.timeout(PROBE_TIMEOUT_MS)]) : AbortSignal.timeout(PROBE_TIMEOUT_MS),
    );
    const row = response.sources.find((item) => item.source === source);
    ok = row?.status === 'ready';
    if (!ok) code = row?.code;
  } catch (reason) {
    if (signal?.aborted) throw reason;
    ok = false;
    code = reason instanceof ApiError ? reason.code : 'NETWORK';
  }
  const entry = judgeProbeOutcome({ ok, code }, started);
  recordReachability([[source, entry]]);
  return entry;
}

// 后台整站探测的单飞控制：发现页挂载时补齐过期/缺失的源，避免每次导航重复探测。
let ensureController: AbortController | null = null;
let lastEnsuredAt = 0;

export async function ensureFreshReachability(sources: string[], options: { force?: boolean } = {}): Promise<void> {
  load();
  const now = Date.now();
  const stale = options.force
    ? [...new Set(sources)]
    : sources.filter((source) => {
        const entry = store.get(source);
        return !entry || now - entry.at > TTL_MS;
      });
  if (!stale.length) return;
  if (options.force) { ensureController?.abort(); ensureController = null; }
  else if (ensureController || now - lastEnsuredAt < TTL_MS) return;
  lastEnsuredAt = now;
  const controller = new AbortController();
  ensureController = controller;
  const queue = stale.values();
  const worker = async () => {
    for (const source of queue) {
      if (controller.signal.aborted) return;
      try { await probeSource(source, controller.signal); } catch { /* 单源失败不拖垮其他源 */ }
    }
  };
  try { await Promise.all(Array.from({ length: Math.min(PROBE_CONCURRENCY, stale.length) }, worker)); }
  finally { if (ensureController === controller) ensureController = null; }
}

export function abortReachabilityProbe() {
  ensureController?.abort();
  ensureController = null;
}
