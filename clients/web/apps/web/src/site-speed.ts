import { api, ApiError, type Source } from './api.js';
import { PROBE_TIMEOUT_MS, judgeProbeOutcome, recordReachability } from './site-reachability.js';

let elapsed: ReadonlyMap<string, number> | undefined;

export function siteResponseTimes() {
  return elapsed;
}

export function clearSiteResponseTimes() {
  elapsed = undefined;
}

export async function measureSiteResponseTimes(sources: Source[], signal: AbortSignal, progress: (done: number, total: number) => void) {
  const sites = sources.filter(({ enabled, installed, manifest }) =>
    enabled && installed !== false && !manifest?.metadataOnly && !manifest?.rankingOnly && !manifest?.reverseSearchOnly &&
    (manifest?.capabilities as Record<string, unknown> | undefined)?.feed === true);
  const queue = sites.values();
  const result = new Map<string, number>();
  let done = 0;
  progress(done, sites.length);
  async function worker() {
    for (const site of queue) {
      signal.throwIfAborted();
      const started = performance.now();
      try {
        const response = await api.discovery({source: site.source, refresh: true, limit: 1},
          AbortSignal.any([signal, AbortSignal.timeout(PROBE_TIMEOUT_MS)]));
        const row = response.sources.find((source) => source.source === site.source);
        // 可达性的 at 用墙钟时间（TTL 判断），耗时才用 performance.now()。
        const probedAt = Date.now();
        if (row?.status === 'ready') {
          result.set(site.source, Math.round(performance.now() - started));
          recordReachability([[site.source, judgeProbeOutcome({ok: true}, probedAt)]]);
        } else {
          // 服务端对全失败的源直接抛错，能走到这里的失败行属于防御分支。
          recordReachability([[site.source, judgeProbeOutcome({ok: false, code: row?.code}, probedAt)]]);
        }
      } catch (reason) {
        signal.throwIfAborted();
        // 探测超时或网络异常：非 ApiError 统一记为 NETWORK，供可达性灰置使用。
        recordReachability([[site.source, judgeProbeOutcome(
          {ok: false, code: reason instanceof ApiError ? reason.code : 'NETWORK'}, Date.now())]]);
      }
      progress(++done, sites.length);
    }
  }
  await Promise.all(Array.from({length: Math.min(6, sites.length)}, worker));
  signal.throwIfAborted();
  elapsed = result;
}
