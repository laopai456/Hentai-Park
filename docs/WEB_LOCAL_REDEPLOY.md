# Web 本机部署重装速查

[返回项目首页](../README.md)

> 生成时间：2026-12-15
> 目的：Windows 重装或换机后跳过踩坑，直接恢复 Web 本机实例。
> 部署形态：`clients/web` 源码启动（Server 模式 `WEB_SESSION_MODE=server` + 免凭据 `WEB_ALLOW_ANONYMOUS=true`，2026-12-17 起），数据与密钥全部保存在本机，不使用 Docker。

---

## 一、结论先行

重装后恢复只需五步：装工具链 → 拉代码 → 构建三连 → 放回三样备份 → 双击 `start-web.bat`。

**重装前必须备份的三样东西**（全部被 Git 忽略、不在仓库里，重装即丢）：

| 备份项 | 位置 | 内容 |
| --- | --- | --- |
| 实例配置 | `clients/web/.env` | 会话模式、免凭据开关、出站代理等本机配置 |
| 数据目录 | `clients/web/data/` | SQLite、站点登录状态、下载、插件、自动备份 |
| 实例密钥 | `~/.hentai-park/web-keys/` | `park-data.key`（数据加密密钥）与 `auth-token.txt` |

**密钥红线**：`park-data.key` 丢失后，已加密的站点私有数据、Cookie 和会话无法解密，没有补救手段。登录用的 `AUTH_TOKEN` 只是实例凭据，不能替代加密密钥（详见 [DEPLOYMENT.md §先准备卷外密钥](../clients/web/DEPLOYMENT.md#先准备卷外密钥)）。

**不需要备份**：`node_modules/`、`apps/*/dist/`、`*.tsbuildinfo`——重装后由构建重建。

---

## 二、版本与路径速查

| 用途 | 值 |
| --- | --- |
| 仓库 | `C:\Users\w\Hentai-Park`（重装后从 origin 重新克隆） |
| Node.js | 24.22.3+（24.x LTS，见 `clients/web/.nvmrc`） |
| pnpm | 10.33.2 |
| Rust / C 工具链 | rustup + MSVC C++ Build Tools |
| 访问地址 | `http://127.0.0.1:8787` |
| 启动入口 | `clients/web/start-web.bat`（开发调试用 `dev-web.bat`） |
| 出站代理 | 本机 0dcloud 代理内核（`.env` 的 `WEB_HTTP_PROXY` 指向其本地端口） |
| 0dcloud 域名清单 | [代理排障记录](PROXY_TROUBLESHOOTING.md) 与 [proxy_domains.txt](proxy_domains.txt)，均已入库，重装 0dcloud 后照单恢复 |
| 外网访问 | Tailscale 隧道，见「六、外网访问」 |

---

## 三、恢复步骤

1. **装工具链**：Node.js 24.22.3+、pnpm 10.33.2、rustup 与 MSVC C++ Build Tools。
2. **拉代码**：从 origin 克隆仓库到原路径。
3. **构建**（在 `clients/web` 下按顺序执行）：

   ```powershell
   pnpm install --frozen-lockfile
   pnpm build
   pnpm --filter @hentai-park/browser-worker exec playwright install chromium
   ```

4. **放回备份**：`.env` 放回 `clients/web/`，`data/` 放回 `clients/web/`，`web-keys/` 放回 `~/.hentai-park/`。务必在首次启动之前放回，避免启动时生成新密钥填进目录。
5. **启动**：双击 `clients/web/start-web.bat`，浏览器打开 `http://127.0.0.1:8787`，免凭据模式下打开即用、无需登录。首次启动会安装内置插件，稍慢属正常。

---

## 四、`.env` 本实例用到的键

完整模板见 `clients/web/.env.example`，`start` / `dev` 脚本通过 `node --env-file-if-exists=.env` 自动加载。本实例在模板默认值之外设置了：

| 键 | 值（占位） | 作用 |
| --- | --- | --- |
| `WEB_SESSION_MODE` | `server` | Server 模式：监听 `0.0.0.0`，私网/Tailscale 直连可达 |
| `WEB_ALLOW_ANONYMOUS` | `true` | 免凭据登录（2026-12-17 起）：会话自动建立，打开即用；私网与 CSRF 校验保留 |
| `HOST` | `0.0.0.0` | Server 模式必须监听非回环地址，配合防火墙规则限制来源 |
| `WEB_HTTP_PROXY` | `http://127.0.0.1:<代理端口>` | 出站 HTTP(S) CONNECT 代理，TLS 主机与证书校验保持开启 |
| `WEB_HTTP_PROXY_ALLOW_LOCAL` | `true` | 允许本地回环代理，不设则本地代理地址被拒绝 |

其余键沿用 `.env.example` 默认值（`PORT=8787`、`DATA_DIR=./data`、`WEB_DATA_KEY_FILE` 指向 `~/.hentai-park/web-keys/park-data.key`）。`AUTH_TOKEN` 已从 `.env` 移除（免凭据模式要求不设）；如需回退有凭据模式，删掉 `WEB_ALLOW_ANONYMOUS` 并把 `auth-token.txt` 里的值填回 `AUTH_TOKEN`。

---

## 五、踩坑记录

- **源站 `SecureConnectionError`**：不是代理不通，也不是站点挂了，而是源站域名被 DNS 污染后按国内假 IP 直连。完整判据与 0dcloud 自定义代理域名清单见[代理排障记录](PROXY_TROUBLESHOOTING.md)；Web 端出站另需 `.env` 的 `WEB_HTTP_PROXY` 指向同一代理内核。
- **本地代理被拒**：`WEB_HTTP_PROXY` 指向回环或私网地址时，必须同时设 `WEB_HTTP_PROXY_ALLOW_LOCAL=true`。
- **启动报 `INVALID_AUTH_TOKEN`**：Server 模式下既没设 `WEB_ALLOW_ANONYMOUS=true` 又没设有效 `AUTH_TOKEN`（缺失、过短或仍是示例值）。要么恢复免凭据开关，要么用 `openssl rand -hex 32` 重新生成并保持与 `~/.hentai-park/web-keys/auth-token.txt` 一致。
- **密钥与数据必须成对恢复**：只恢复 `data/` 不恢复 `web-keys/park-data.key`（或反之），旧站点会话与加密数据都无法读取。两处必须来自同一实例。
- **勿删 `data/`**：本机模式没有独立数据卷，删目录等于清空书库、进度与站点登录（Docker 部署对应"勿 `docker compose down -v`"）。
- **8787 端口冲突**：`start-web.bat` 会询问是否终止 `dev-web` 启动的旧服务，或改用随机可用端口；浏览器打不开时先看服务终端显示的实际地址。

---

## 六、外网访问（Tailscale）

2026-12-15 配置并通过手机真机验证。外网设备与本机组成 Tailscale 网络（WireGuard 隧道）；对实例而言这就是一次「直连私网地址」，纯 HTTP 即可，无需 HTTPS、反向代理或改 `.env`——实例的直连地址检查本来就放行 Tailscale 所用的 `100.64.0.0/10`（见[部署说明](../clients/web/DEPLOYMENT.md)「选择网络边界」）。

| 项目 | 值 |
| --- | --- |
| 组网 | Tailscale，Windows 服务名 `Tailscale`，开机自启 |
| 本机隧道地址 | 用 `tailscale ip -4` 查询（当前 `100.106.19.5`，重装或重新登录后可能变化） |
| 外网访问地址 | `http://<本机隧道地址>:8787`，免凭据模式打开即用（各地址独立会话，无需登录） |
| 防火墙 | 入站规则「HentaiPark Web 8787 (Tailscale only)」，仅放行 `100.64.0.0/10`，局域网与公网不受影响 |
| 无人值守 | 已执行 `tailscale set --unattended`，注销桌面后隧道保持在线（验证方法：注销 Windows 后用手机访问） |

重装 Windows 或换机后，除正文的恢复步骤外，重建外网访问：

```powershell
winget install --id Tailscale.Tailscale --silent
tailscale login        # 浏览器完成登录后执行下一句
tailscale set --unattended
New-NetFirewallRule -DisplayName 'HentaiPark Web 8787 (Tailscale only)' -Direction Inbound -Protocol TCP -LocalPort 8787 -RemoteAddress 100.64.0.0/10 -Action Allow -Profile Any
```

日常使用没有启动顺序要求：Tailscale 随系统自启，实例手动启动（见第三节），两者独立；手机端保持 Tailscale 开关 ON，Safari 直接开地址即可。打不开时按序排查：手机 Tailscale 是否在线 → 本机实例是否在跑（8787 是否监听）→ 防火墙规则是否还在。

## 七、相关文档

- [Web 部署（Compose / NAS / HTTPS）](../clients/web/DEPLOYMENT.md)
- [Web 本机运行说明](../clients/web/README.md)
- [代理排障记录](PROXY_TROUBLESHOOTING.md)
