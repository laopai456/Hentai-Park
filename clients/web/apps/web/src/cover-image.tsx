import { uuid } from './uuid.js';
import { useEffect, useRef, useState } from 'react';
import { api, directImageUrl, mediaUrl, type MediaTokenRequest } from './api.js';
import { useSharedState } from './native.js';
import { t } from './i18n.js';

export type CoverScope = 'cards' | 'transient';

// <img> 的 onError 不暴露失败状态码：失败后用 fetch 复核同一地址，把真实原因显示在失败卡片上。
// 只复核一次失败封面（媒体桶限流充足），成功则维持通用文案，交给用户手点重试。
function coverReason(code?: string): string | undefined {
  switch (code) {
    case 'NETWORK': return t('网络中断');
    case 'TIMEOUT': return t('连接超时');
    case 'HTTP':
    case 'PARSE': return t('站点响应异常');
    case 'CLOUDFLARE': return t('需要原站验证');
    case 'AUTH':
    case 'LOGIN_REQUIRED': return t('需要登录');
    default: return undefined;
  }
}
async function probeCoverReason(url: string): Promise<string | undefined> {
  try {
    const response = await fetch(url, { credentials: 'include' });
    if (!response.ok) {
      const body = (await response.json().catch(() => null)) as { error?: { code?: string } } | null;
      return coverReason(body?.error?.code);
    }
    return undefined;
  } catch {
    return t('网络中断');
  }
}

let cacheVersion = 0;
const refreshKey = 'hp:cover-refresh';
let coverRevision = '';
try { coverRevision = localStorage.getItem(refreshKey) ?? ''; } catch { /* 无持久存储时仅刷新当前页面。 */ }
const versionListeners = new Set<() => void>();

export function configureCoverCache(_mb: number) {
  /* Server-side partitioned LRU + native HTTP ETag/Cache-Control now manages cover storage without JS Blob duplication. */
}

export function clearCoverImages(_source?: string) {
  cacheVersion++;
  versionListeners.forEach((fn) => fn());
}

export async function clearBrowserCoverCache() {
  if (typeof caches !== 'undefined') {
    await Promise.all([caches.delete('hentai-park-cover-cache-cards-v1'), caches.delete('hentai-park-cover-cache-v2')]);
  }
  coverRevision = uuid();
  try { localStorage.setItem(refreshKey, coverRevision); } catch { /* 当前页面仍可重新请求封面。 */ }
  clearCoverImages();
}

if (typeof window !== 'undefined') {
  window.addEventListener('hp:browse-invalidated', () => clearCoverImages());
  window.addEventListener('storage', event => {
    if (event.key === refreshKey) {
      coverRevision = event.newValue ?? '';
      clearCoverImages();
    }
  });
}

// 原生懒加载只会推迟图片 GET，不会推迟其前的授权请求：离屏封面先门控，接近视口（400px 预载距）再申请 token
const pendingCovers = new WeakMap<Element, () => void>();
let coverObserver: IntersectionObserver | undefined;

function loadWhenNear(element: Element | null, load: () => void) {
  if (!element || typeof IntersectionObserver === 'undefined') {
    load();
    return;
  }
  const observer = coverObserver ??= new IntersectionObserver((entries, self) => {
    for (const { target, isIntersecting } of entries) {
      if (!isIntersecting) continue;
      const start = pendingCovers.get(target);
      pendingCovers.delete(target);
      self.unobserve(target);
      start?.();
    }
  }, { rootMargin: '400px' });
  pendingCovers.set(element, load);
  observer.observe(element);
  return () => {
    observer.unobserve(element);
    pendingCovers.delete(element);
  };
}

/**
 * 1-RTT Image Component: uses deterministic `/api/v1/media/direct/:authorizationId` directly in `<img>`
 * (zero `POST /api/v1/media/tokens` preflight storm, zero JS ReadableStream/Blob duplication, native HTTP cache).
 * Falls back to `api.mediaToken` only for legacy payloads lacking `directUrl`.
 */
export function CoverImage({
  authorization,
  alt,
  className = '',
  retryLabel = t('重试图片'),
  scope: _scope = 'transient',
  eager = false,
  allowUnblur = false,
  openOnError = false,
}: {
  authorization: MediaTokenRequest;
  alt: string;
  className?: string;
  retryLabel?: string;
  scope?: CoverScope;
  eager?: boolean;
  allowUnblur?: boolean;
  openOnError?: boolean;
}) {
  const shared = useSharedState();
  const direct = directImageUrl(authorization);
  const [attempt, setAttempt] = useState(0);
  const [fallbackToken, setFallbackToken] = useState<string>();
  const [error, setError] = useState<string>();
  const [unblurred, setUnblurred] = useState(false);
  const [, setBuster] = useState(cacheVersion);
  const container = useRef<HTMLDivElement>(null);
  // 失败原因复核是异步的：重试后丢弃迟到结果，避免覆盖新一轮加载的状态。
  const attemptRef = useRef(attempt);
  attemptRef.current = attempt;

  useEffect(() => {
    const listener = () => setBuster(cacheVersion);
    versionListeners.add(listener);
    return () => {
      versionListeners.delete(listener);
    };
  }, []);

  useEffect(() => {
    setError(undefined);
    setFallbackToken(undefined);
    if (direct) return;
    const abort = new AbortController();
    const stopWatching = loadWhenNear(eager ? null : container.current, () => {
      void api
        .mediaToken(authorization, abort.signal)
        .then((grant) => {
          if (!abort.signal.aborted) setFallbackToken(grant.token);
        })
        .catch((reason) => {
          if (!abort.signal.aborted) {
            setError(reason instanceof Error ? reason.message : t('图片加载失败，请重试。'));
          }
        });
    });
    return () => {
      stopWatching?.();
      abort.abort();
    };
  }, [direct, eager, authorization.authorizationId, authorization.resourceKey, attempt]);

  const base = direct ?? (fallbackToken ? mediaUrl(fallbackToken) : undefined);
  let resolvedSrc = base;
  if (base && (coverRevision || attempt)) {
    const url = new URL(base, window.location.href);
    if (coverRevision) url.searchParams.set('coverRefresh', coverRevision);
    if (attempt) url.searchParams.set('retry', String(attempt));
    resolvedSrc = url.href;
  }

  return (
    <div
      ref={container}
      className={'authorized-image ' + className}
      data-unblurred={unblurred ? 'true' : undefined}
    >
      {error ? (
        <div className="image-error" role="status">
          <span>{error}</span>
          <button
            type="button"
            className="chip"
            onClick={(e) => {
              e.preventDefault();
              e.stopPropagation();
              setError(undefined);
              setAttempt((n) => n + 1);
            }}
          >
            {retryLabel}
          </button>
          {openOnError && resolvedSrc ? <a href={resolvedSrc} target="_blank" rel="noreferrer">{t('查看图片')}</a> : null}
        </div>
      ) : resolvedSrc ? (
        <>
          <img
            src={resolvedSrc}
            alt={alt}
            loading={eager ? 'eager' : 'lazy'}
            decoding="async"
            onError={() => {
              const probed = resolvedSrc;
              const atError = attempt;
              setError(t('图片加载失败，请重试。'));
              if (!probed) return;
              void probeCoverReason(probed).then((reason) => {
                if (reason && attemptRef.current === atError) setError(t('图片加载失败（{reason}）', { reason }));
              });
            }}
          />
          {allowUnblur && shared.coverBlur ? (
            <button
              type="button"
              className="cover-unblur-btn"
              onClick={(e) => {
                e.preventDefault();
                e.stopPropagation();
                setUnblurred((v) => !v);
              }}
            >
              {unblurred ? t('模糊') : t('清晰')}
            </button>
          ) : null}
        </>
      ) : (
        <div className="image-placeholder" aria-hidden="true" />
      )}
    </div>
  );
}
