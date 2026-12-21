// 可达性判定规则：零依赖纯函数，供 site-reachability.ts 与离线验证脚本共用。
// 临时门槛类错误码：站点可达但有暂时门槛（验证/限流/确认），有恢复入口，不灰置。
// 登录类（AUTH/LOGIN_REQUIRED）按用户要求同样灰置（提示「需要登录」，登录入口保留在站点管理页）。
const GATE_CODES: ReadonlySet<string> = new Set([
  'VERIFICATION_REQUIRED', 'RATE_LIMITED', 'CONFIRM_REQUIRED',
]);
const LOGIN_CODES: ReadonlySet<string> = new Set(['AUTH', 'LOGIN_REQUIRED']);

/** 登录类失败：同样灰置，但提示「需要登录」而非「无法访问」。 */
export function isLoginCode(code?: string): boolean {
  return code !== undefined && LOGIN_CODES.has(code);
}

/** 门槛态之外的失败（含未知码与传输异常）都视为无法访问。 */
export function isUnreachableCode(code?: string): boolean {
  return code === undefined || !GATE_CODES.has(code);
}

/** 有 discovery 能力才参与探测：feeds 为空的源（反搜/资料等专用源）不探测也不灰置。 */
export function supportsDiscovery(manifest?: Record<string, unknown>): boolean {
  if (!manifest) return true;
  const feeds = manifest.feeds;
  return Array.isArray(feeds) && feeds.length > 0;
}

/** 纯函数：把探测结果映射为可达性状态。 */
export function judgeProbeOutcome(outcome: { ok: boolean; code?: string }, at: number): SiteReachability {
  return outcome.ok
    ? { state: 'ready', at }
    : { state: 'failed', code: outcome.code, at };
}

export type SiteProbeState = 'ready' | 'failed';
export type SiteReachability = { state: SiteProbeState; code?: string; at: number };
