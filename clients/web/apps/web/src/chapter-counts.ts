import { useEffect, useSyncExternalStore } from 'react';
import { workIdentityKey } from '@hentai-park/domain-model';
import type { ApiWork } from './api.js';
import { api } from './api.js';

// 卡片集数的补齐与刷新：缓存优先显示；未知/过期的作品经详情接口后台串行补拉，成功后原位更新。
const counts = new Map<string, number>();
const attempted = new Set<string>();
const queued = new Set<string>();
const listeners = new Set<() => void>();
const jobs: Array<{ identity: string; source: string; workId: string; refresh: boolean; stamp: string }> = [];
const enrichWindow: number[] = [];
const refreshWindow: number[] = [];
let running = false;
const enrichBudget = 12, refreshBudget = 8, windowMs = 60_000;

function notify() {
  for (const listener of listeners) listener();
}
function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}
function eligible(work: ChapterCountSource): boolean {
  if (typeof work.workId !== 'string' || !work.workId) return false;
  if ((work as ApiWork).presentation === 'post' || (work as ApiWork).category === 'live') return false;
  if ((work as ApiWork).mediaKind === 'game' || (work as ApiWork).capabilities?.metadataOnly) return false;
  if (typeof work.chapterCount === 'number' && work.chapterCount > 0 && work.chapterCountStale !== true) return false;
  return true;
}
function schedule(work: ChapterCountSource, refresh: boolean) {
  const identity = workIdentityKey({ source: work.source, id: String(work.workId) });
  const stamp = (refresh ? 'r:' : 'e:') + identity;
  if (attempted.has(stamp) || queued.has(stamp)) return;
  queued.add(stamp);
  jobs.push({ identity, source: work.source, workId: String(work.workId), refresh, stamp });
  void pump();
}
async function pump(): Promise<void> {
  if (running || document.hidden) return;
  running = true;
  try {
    while (jobs.length && !document.hidden) {
      const now = Date.now();
      while (enrichWindow.length && now - enrichWindow[0]! > windowMs) enrichWindow.shift();
      while (refreshWindow.length && now - refreshWindow[0]! > windowMs) refreshWindow.shift();
      const job = jobs[0]!;
      const bucket = job.refresh ? refreshWindow : enrichWindow;
      if (job.refresh ? refreshWindow.length >= refreshBudget : enrichWindow.length >= enrichBudget) {
        await new Promise((resolve) => setTimeout(resolve, Math.min(windowMs, windowMs - (now - (bucket[0] ?? now)) + 500)));
        continue;
      }
      jobs.shift();
      queued.delete(job.stamp);
      attempted.add(job.stamp);
      (job.refresh ? refreshWindow : enrichWindow).push(Date.now());
      try {
        const work = await api.work(job.source, job.workId, undefined);
        const listed = typeof work.chapterCount === 'number' && work.chapterCount > 0 ? work.chapterCount : undefined;
        if (listed !== undefined) {
          counts.set(job.identity, listed);
          notify();
        }
      } catch {
        // 静默让路：本会话不再重试该目标，下次会话重新评估
      }
    }
  } finally {
    running = false;
    if (jobs.length && !document.hidden) void pump();
  }
}
document.addEventListener('visibilitychange', () => {
  if (!document.hidden && jobs.length) void pump();
});

export type ChapterCountSource = {
  source: string;
  workId: string;
  chapterCount?: number | null;
  chapterCountStale?: boolean;
};

/** Subscribes the card to its chapter count and queues background fill/refresh when the local cache is missing or stale. */
export function useChapterCount(work: ChapterCountSource): number | undefined {
  const identity = workIdentityKey({ source: work.source, id: String(work.workId) });
  const count = useSyncExternalStore(subscribe, () => counts.get(identity));
  const known = work.chapterCount;
  const stale = work.chapterCountStale === true;
  useEffect(() => {
    if (!eligible(work)) return;
    if (typeof known === 'number' && known > 0) {
      if (stale) schedule(work, true);
      return;
    }
    schedule(work, false);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- 仅随键与缓存状态重估
  }, [identity, known, stale]);
  return count;
}
