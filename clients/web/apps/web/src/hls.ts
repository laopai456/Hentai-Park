import {t} from './i18n.js';
import Hls from 'hls.js';
import workerPath from 'hls.js/dist/hls.worker.js?url';

/** 从 hls.js 的 xhr 加载器细节里取实例返回的服务器错误码，便于用户截图排障。 */
function serverErrorCode(loader: unknown): string | undefined {
  const text = (loader as {responseText?: unknown} | undefined)?.responseText;
  if (typeof text !== 'string') return undefined;
  try {
    const json = JSON.parse(text) as {error?: {code?: unknown}};
    return typeof json.error?.code === 'string' ? json.error.code : undefined;
  } catch {
    return undefined;
  }
}

export function attachHls(media: HTMLMediaElement, source: string, onError: (message: string) => void) {
  const initial=new URL(source,window.location.origin);
  const offline=/^\/api\/v1\/offline\/[^/]+\/files\/\d+$/.test(initial.pathname)?initial.pathname.slice(0,initial.pathname.lastIndexOf('/')+1):undefined;
  const allowed=(target:URL)=>target.origin===window.location.origin&&(offline?target.pathname.startsWith(offline)&&/^\d+$/.test(target.pathname.slice(offline.length)):target.pathname.startsWith('/api/v1/media/'));
  if(!allowed(initial))throw new Error(t("HLS资源不在实例授权链中"));
  if (!Hls.isSupported()) {
    if (media.canPlayType('application/vnd.apple.mpegurl')) { media.src = source; return () => undefined; }
    throw new Error(t("当前浏览器不支持HLS播放"));
  }
  const player = new Hls({
    workerPath,
    // 缓冲更激进：本地实例链路下尽量吃满带宽；按画面尺寸封顶码率，移动端少拉无用高清档
    maxBufferLength: 60,
    maxBufferSize: 90,
    maxMaxBufferLength: 120,
    backBufferLength: 60,
    capLevelToPlayerSize: true,
    startFragPrefetch: true,
    // 瞬断恢复：默认 1s 起步、64s 封顶的重试对秒级瞬断太迟钝，收紧节奏
    fragLoadingMaxRetry: 6,
    fragLoadingRetryDelay: 500,
    fragLoadingMaxRetryTimeout: 8000,
    manifestLoadingMaxRetry: 2,
    manifestLoadingRetryDelay: 500,
    manifestLoadingMaxRetryTimeout: 8000,
    levelLoadingMaxRetry: 2,
    levelLoadingRetryDelay: 500,
    levelLoadingMaxRetryTimeout: 8000,
    xhrSetup(xhr, url) { const target = new URL(url, window.location.origin); if (!allowed(target)) throw new Error(t("HLS资源不在实例授权链中")); xhr.withCredentials = true; },
  });
  player.on(Hls.Events.ERROR, (_event, data) => {
    if (!data.fatal) return;
    const status = (data.response as {code?: unknown} | undefined)?.code;
    const server = serverErrorCode(data.networkDetails);
    const detail = [status !== undefined ? 'HTTP ' + String(status) : '', server].filter(Boolean).join(' · ');
    onError(t("HLS播放失败：") + data.details + (detail ? `（${detail}）` : '') + t("，可重取授权后重试。"));
  });
  /* 清单解析即知分辨率：元数据解出前先把画面比例递给播放器摆框（竖屏剧播放前不再横 16:9）。 */
  player.on(Hls.Events.MANIFEST_PARSED, (_event, data) => {
    const level = (data.levels as Array<{width?:number;height?:number}>).find((item) => item.width && item.height);
    if (level) media.dispatchEvent(new CustomEvent('hp:media-ratio', { detail: level.width! / level.height! }));
  });
  player.attachMedia(media); player.loadSource(source);
  return () => player.destroy();
}
