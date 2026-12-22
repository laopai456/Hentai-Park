// 顶栏出口模式控件：仅当实例配置了 EGRESS_MODE_FILE（GET 返回可用）时渲染，
// 其他部署整体隐藏。三档分段切换即时生效（分流器按 mtime 热加载），测速就近气泡反馈。
import { useCallback, useEffect, useRef, useState } from 'react';
import { ApiError, egress, egressSpeedtest, setEgressMode, type EgressMode, type EgressSpeedtestItem } from './api.js';
import { t } from './i18n.js';

const MODES: EgressMode[] = ['split', 'mihomo', 'tokyo'];
const modeLabel = (mode: EgressMode) => (mode === 'split' ? t('分流') : mode);

// 测速失败码转可读文案；未知码并入网络中断，避免裸技术标识直达用户。
function speedtestErrorText(code: string): string {
  switch (code) {
    case 'PROXY_UNREACHABLE': return t('代理无法连接');
    case 'PROXY_REJECTED': return t('代理拒绝连接');
    case 'CONNECT_TIMEOUT':
    case 'TIMEOUT': return t('连接超时');
    case 'TLS_FAILED': return t('TLS 握手失败');
    case 'HTTP_STATUS': return t('测速响应异常');
    case 'INCOMPLETE': return t('测速下载不完整');
    case 'CONFIG': return t('测速配置无效');
    default: return t('网络中断');
  }
}

function speedtestLine(item: EgressSpeedtestItem): string {
  if (item.ok && typeof item.mbps === 'number') return `${item.name} · ${item.mbps} Mbps · ${item.ms} ms`;
  return `${item.name} · ${item.error ? speedtestErrorText(item.error) : t('网络中断')}`;
}

export function EgressSwitch() {
  const [mode, setMode] = useState<EgressMode | undefined>(undefined);
  const [proxyOnline, setProxyOnline] = useState(true);
  const [hidden, setHidden] = useState(false);
  const [switching, setSwitching] = useState(false);
  const [switchError, setSwitchError] = useState<string>();
  const [testing, setTesting] = useState(false);
  const [items, setItems] = useState<EgressSpeedtestItem[]>();
  const [panelOpen, setPanelOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    let active = true;
    const load = () => {
      egress().then((state) => {
        if (!active) return;
        setMode(state.mode);
        setProxyOnline(state.proxyOnline !== false);
        setHidden(false);
      }).catch((error: unknown) => {
        if (!active) return;
        // 未配置（404）按部署差异整体隐藏；其余失败同样不阻塞顶栏，等网络恢复再取。
        setHidden(true);
        if (!(error instanceof ApiError) || error.status !== 404) window.addEventListener('online', load, { once: true });
      });
    };
    load();
    return () => { active = false; };
  }, []);

  useEffect(() => {
    if (!panelOpen) return;
    const close = (event: MouseEvent) => {
      if (rootRef.current && !rootRef.current.contains(event.target as Node)) setPanelOpen(false);
    };
    const escape = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setPanelOpen(false);
    };
    document.addEventListener('mousedown', close);
    document.addEventListener('keydown', escape);
    return () => {
      document.removeEventListener('mousedown', close);
      document.removeEventListener('keydown', escape);
    };
  }, [panelOpen]);

  const switchMode = useCallback((next: EgressMode) => {
    if (next === mode || switching) return;
    setSwitching(true);
    setSwitchError(undefined);
    setEgressMode(next).then((state) => {
      setMode(state.mode);
      setSwitching(false);
    }).catch((error: unknown) => {
      setSwitchError((error instanceof Error && error.message) || t('切换失败'));
      setSwitching(false);
    });
  }, [mode, switching]);

  const runSpeedtest = useCallback(() => {
    if (testing) return;
    setTesting(true);
    setPanelOpen(true);
    setItems(undefined);
    egressSpeedtest().then((state) => {
      setItems(state.items);
      setTesting(false);
    }).catch((error: unknown) => {
      setItems([{ name: t('测速'), ok: false, ms: 0, error: error instanceof ApiError ? error.code : undefined }]);
      setTesting(false);
    });
  }, [testing]);

  if (hidden || mode === undefined) return null;
  return (
    <div className="egress-switch" ref={rootRef}>
      <div className="segmented-tabs egress-tabs" role="group" aria-label={t('出口模式')}>
        {MODES.map((entry) => (
          <button
            key={entry}
            type="button"
            className={'segmented-tab' + (mode === entry ? ' active' : '')}
            aria-pressed={mode === entry}
            disabled={switching}
            onClick={() => switchMode(entry)}
          >
            {modeLabel(entry)}
          </button>
        ))}
      </div>
      <button
        type="button"
        className="chip egress-speedtest"
        disabled={testing}
        onClick={runSpeedtest}
      >
        {testing ? t('正在测速') : t('测速')}
      </button>
      {proxyOnline === false ? (
        <span className="egress-status" role="status">{t('出口离线')}</span>
      ) : null}
      {switchError ? (
        <span className="egress-status" role="alert">{switchError}</span>
      ) : null}
      {panelOpen ? (
        <div className="egress-panel" role="status" aria-live="polite">
          <strong>{t('出口模式')}</strong>
          {testing ? <span>{t('正在测速')}</span> : items?.map((item, index) => <span className="egress-line" key={item.name + index}>{speedtestLine(item)}</span>)}
        </div>
      ) : null}
    </div>
  );
}
