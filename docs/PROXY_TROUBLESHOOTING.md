# HentaiPark 代理排障与配置记录

[返回项目首页](../README.md)

> 生成时间：2026-12-14，更新：2026-12-15
> 适用环境：Windows 11 / HentaiPark 0.15.6-87 x64 portable / 0dcloud 2.0.28（mihomo 内核）

---

## 一、结论先行

游戏里某些源站报 `SecureConnectionError`，**不是 VPN 不通，也不是站点挂了**，而是：

1. 这些域名被 DNS 污染，解析到假 IP（`183.192.65.101`，中国移动段）；
2. 0dcloud 在**规则模式**下按 IP 判断（`GEOIP,CN,DIRECT`），假 IP 是国内段 → 判成**直连**；
3. 直连到那台假服务器 → TLS 握手被 RST → 游戏报 `SecureConnectionError`。

**最终解法：把游戏 `assets\sources` 里全部源站域名一次性写入 0dcloud 的「自定义代理域名」**（前置 `DOMAIN,<域名>,Proxy` 规则），现共 295 条（2026-12-15 追加案例二的 `pic.hfdqcn.cn`）。国内站照旧直连，只有这些源站走代理。

---

## 二、关键路径速查

| 用途 | 路径 |
| --- | --- |
| 游戏根目录 | `D:\HentaiPark-0.15.6-87-windows-x64-portable-unsigned\` |
| 源站定义（域名来源） | `<游戏>\assets\sources\`（130+ 个 `.js` + `index.json`） |
| 游戏代理设置 | `<游戏>\data\settings.json` → `"proxy": "127.0.0.1:17891"` |
| 游戏运行日志 | `<游戏>\data\logs\runtime.jsonl` |
| 游戏崩溃日志 | `<游戏>\data\logs\crash.log` |
| 0dcloud 自定义域名 | `%APPDATA%\0dcloud\0dcloud\shared_preferences.json` → `flutter.custom_proxy_domains` |
| 0dcloud 配置总入口 | 同文件 → `flutter.config`（内含完整 mihomo 配置 JSON） |
| 0dcloud 代理组快照 | `%APPDATA%\0dcloud\0dcloud\groups_snapshot.json` |
| 0dcloud 内核 | `C:\Program Files\0dcloud\0dcloudCore.exe`（由 `0dcloudService.exe` 以 SYSTEM 拉起） |
| 0dcloud 服务日志 | `C:\ProgramData\0dcloud\helper.log` |
| 域名清单留档 | `C:\Users\w\park_proxy_domains.txt` |

---

## 三、故障现象与判据

### 截图/界面

```
aihuangdou.com: 无法连接
(SecureConnectionError)
```

### 日志里的字段（`data\logs\runtime.jsonl`）

```json
{"ts":...,"fields":{"event":"source","site":"huangdou","action":"feed",
 "code":"NETWORK","reason":"CONNECTION","transport":"native",
 "host":"aihuangdou.com","message":"{host}: 无法连接（{error}）"}}
```

**两种错误码的区分（重要）：**

| 日志 code / reason | 含义 |
| --- | --- |
| `TIMEOUT` / `CONNECT_TIMEOUT` | TCP 都连不上（没走代理，或被运营商掐） |
| `NETWORK` / `CONNECTION` + `SecureConnectionError` | TCP 连上了，TLS 握手失败（连到了错误的服务器） |

日志里的 `host` 字段是**唯一可靠的域名来源**（源站域名不落盘，只在这里出现）。

### DNS 污染特征

```
aihuangdou.com   -> 183.192.65.101 + 1100:2200:3300:4400:5500:6600:7700:8800
huangguoai.com   -> 183.192.65.101 + 1100:2200:3300:4400:5500:6600:7700:8800   ← 同一个 IP
```

- 多个不同域名指向**同一个 IP** → 污染/黑洞
- 出现 `1100:2200:3300:...:8800` 这种规律 IPv6 → 假答案
- `183.192.65.101:80` 返回 `302 Location: http://183.192.65.101`（只会跳回自己的停放页）
- `183.192.65.101:443` TCP 通但 TLS 直接被 RST

用 5 个解析器对比即可确诊：明文 UDP DNS 答案互相矛盾（`8.8.8.8` 甚至返回 `1.1.1.1`），加密 DoH 返回另外的 IP。

---

## 四、0dcloud 当前配置要点

从 `flutter.config` 的 `patchClashConfig` 提取：

| 项 | 值 | 说明 |
| --- | --- | --- |
| `mixed-port` | `17891` | 游戏的 `settings.json` 指向这里 |
| `mode` | `rule` | **规则模式**（全局只是诊断手段） |
| `tun.enable` | `false` | TUN 关着，只有走系统代理的程序吃到代理 |
| `dns.enhanced-mode` | `fake-ip` | 本机返回 198.18.x |
| `dns.nameserver` | doh.pub / dns.alidns.com | 加密 DoH |
| `networkProps.systemProxy` | 需为 `true` | **开关关了就全废** |
| `vpnProps.enable` / `patchClashConfig.tun.enable` | `true` / `false` | VPN 开关开着但 TUN 没开 |

代理组真实名字（`groups_snapshot.json`）：

| 组名 | 类型 |
| --- | --- |
| `Proxy` | Fallback（所有节点）← **规则应指向这个** |
| `自动选择` | URLTest |
| `故障转移` | URLTest |
| `GLOBAL` | Selector（全局模式用） |

> 注意：订阅里**没有**「节点选择」这个组名，写规则别照网上的模板抄。

---

## 五、操作步骤（一次性写法）

### 1. 生成域名清单

域名来自 `<游戏>\assets\sources\`（130+ 个 `.js` + `index.json`），规则：

- 取 `https://` URL 里出现的主机名
- 再补上同文件里出现、但不是 JS 属性名的（排除 `item.id`、`this.store`、`c.poster.id`、`data.cdn.app` 这类噪声）
- 排除所有 `.cn` / `.gov` 域名
- 排除大陆服务：`baidu.com`、`pan.baidu.com`、`115.com`、`cloud.189.cn`、`drive.uc.cn`、`pan.quark.cn`、`pan.xunlei.com`、`www.123pan.com`、`www.123865.com`、`weibo.com`、`api.weibo.com`、`passport.weibo.*`、`login.sina.com.cn`、`qq.com`
- 排除 SDK/注释残留：`login.sina.com`、`ricmoo.com`、`debatingpanda.com`

结果：现 **295 条**，留档 `docs/proxy_domains.txt`（随仓库），本地工作副本在 `C:\Users\w\park_proxy_domains.txt`（一行一个，好删改）。

### 2. 完全退出 0dcloud（关键！）

**必须先退干净**，确认任务管理器里没有：

```
0dcloud.exe        （Flutter 界面，托盘右键 → 退出）
0dcloudCore.exe    （内核，随界面退出）
```

否则客户端会用内存里的旧值把 `shared_preferences.json` **覆盖回去**（已踩过这个坑）。

### 3. 写入 `flutter.custom_proxy_domains`

文件：`%APPDATA%\0dcloud\0dcloud\shared_preferences.json`（单行 JSON）

```json
"flutter.custom_proxy_domains":["10musume.com","123av.com", ... 共 294 条 ...]
```

- 存储格式：**JSON 字符串数组**（不是逗号分隔字符串）
- 改动前先备份（`shared_preferences.json.bak-...`）
- 改完立刻用 `json.load` 校验一遍，别写坏这个文件

### 4. 启动客户端并打开系统代理

1. 启动 0dcloud，确认**规则模式**（不要全局）
2. **手动把首页「系统代理」开关打开**（这个开关会被关掉，且 `networkProps.systemProxy` 可能是 `false`）
3. 确认注册表已生效：

```
reg query "HKCU\Software\Microsoft\Windows\CurrentVersion\Internet Settings" /v ProxyEnable
→ 应为 0x1
reg query "HKCU\Software\Microsoft\Windows\CurrentVersion\Internet Settings" /v ProxyServer
→ 应为 127.0.0.1:17891
```

### 5. 验证

**不看游戏日志也能验证**（快）：

```
经 127.0.0.1:17891 发 CONNECT aihuangdou.com:443
→ 成功时：TLS 握手通过，证书 issuer = Google Trust Services，SAN 含 *.aihuangdou.com
           响应 HTTP/1.1 200 OK，server: cloudflare
→ 失败时：CONNECT 200 之后 TLS 报 SSLEOFError（说明还是被直连了）
```

其他参考（全局模式下实测正常值）：

| 域名 | 证书 issuer | 响应 |
| --- | --- | --- |
| `aihuangdou.com` | Google Trust Services（SAN `*.aihuangdou.com`） | `200 OK`，`server: cloudflare` |
| `huangguoai.com` | Amazon（SAN `huangguoai.com`） | `200 OK`，257 KB，`nginx/1.22.1` |

出口 IP 抽检：全局模式下 `api.ipify.org` 返回 `91.243.81.150`（海外）。

---

## 六、注意事项（踩过的坑）

1. **改配置必须先退客户端。** Flutter shared_preferences 在运行中会用内存值覆盖磁盘 —— 第一次写进 299 条，被 `0dcloud.exe` 一保存就还原成 1 条。
2. **系统代理开关会被关掉。** `ProxyEnable=0` + `networkProps.systemProxy=false` 时，游戏完全不走代理，此时加任何域名规则都没用、重启多少次都一样。这是最容易被误判成"规则不生效"的原因。
3. **全局模式只是诊断手段，不是方案。** 切全局能通 = 站点活着；切回规则又不通 = 规则判错方向。长期挂全局会让国内站变慢。
4. **开 TUN 不解决。** TUN 只改流量路径，规则判定逻辑不变，照样判 `GEOIP,CN,DIRECT`。
5. **改 DNS 不解决。** 已经是 fake-ip + DoH 了，但 mihomo 做 GEOIP 判断时仍要解析真实 IP，污染 DNS 一定渗进来。**只要规则按 IP 判，就一定会中招。**
6. **订阅自带的"非中国域名 → Proxy"救不了这类站。** `geolocation-!cn` / `gfwlist` 是**已知域名清单**（geosite 数据库维护，更新有滞后），冷门新镜像域名不在里面 → 落到 `GEOIP,CN` → 判直连。这是机制性的，换机场也一样。
7. **客户端不支持 GEOSITE 规则。** 「自定义代理域名 / 自定义直连域名」就是全部自定义入口，只接受域名，生成 `DOMAIN,<域名>,Proxy`（**精确匹配，不含子域名**）。所以子域名（`www.` / `api.` / `cdn.` …）都要单独列出来。
8. **别按"清单"思路手工维护。** 源站换了域名就跑一次生成脚本，或从 `runtime.jsonl` 的 `host` 字段提取（一行一条）。**但注意：站点 HTML 里引用的域名（图床、CDN 子域）从源码 js 和日志里都拿不到，是清单的系统性盲区**，见案例二。
9. **风险域名（可能走代理反而变慢/被风控）：** `cycg.xyz`、`www.cycg.xyz`、`pan.cycg.xyz`（大陆站可能性大）、`yandex.com`（不一定需要代理）。哪个源反而打不开，删掉对应行、重启客户端即可。
10. **界面上的「自定义代理域名」写完后不生效也不用急。** 那多半是内核没重载（配置是 SYSTEM 权限的 helper 拉起的 mihomo 在跑），退出重开客户端即可。
11. **`crash.log` 里的 `SqliteException`（NATIVE_CRASH）与网络无关**，别被它带偏。

---

## 七、回滚

| 要回滚什么 | 怎么回滚 |
| --- | --- |
| 域名清单 | 覆盖回备份：`shared_preferences.json.bak-apply-20261214165739`（改前状态：只有 `aihuangdou.com`） |
| 状态更早的备份 | `shared_preferences.json.bak-20261214` |
| 单个域名 | 从 `C:\Users\w\park_proxy_domains.txt` 删掉那一行，退出客户端后重写该 JSON 数组 |
| 全局模式 | 客户端首页 → 出站模式 → 规则 |

---

## 八、案例二：91短剧封面图打不开（2026-12-15）

### 症状

历史里点开 91短剧条目 → "站点无法加载"。**日志里一条相关记录都没有**——后来确认游戏只把 `action:"feed"` 失败写进日志，详情/播放/图片失败全是静默的。用 `grep drama runtime.jsonl` 查不到任何东西，别被"日志干净"迷惑。

### 根因（三重巧合叠加）

1. 封面图域名 **`pic.hfdqcn.cn` 只出现在站点返回的 HTML 里**，源码 `drama91.js` 里没有 → 生成清单时不可能提取到 → 不在清单；
2. 不在清单 → 落到 `GEOIP,CN,DIRECT`，mihomo 用**明文 UDP DNS** 解析（抓包确认内核直接查 223.5.5.5:53），答案被污染：真实 IP（222.186.177.162/163，bplslb CDN）和假 IPv6 `1100:2200:3300:4400:5500:6600:7700:8800` 混着返回；
3. 就算拿到真实 IP 也不稳：实测 **.163 能通、.162 直连被重置**——同一家 CDN 两个 IP 一生一死。

每次加载图片 = 连赢两把硬币（DNS 没被污染 × 拨到对的 IP），输任何一把就是"站点无法加载"。这就是它时好时坏的原因。

### 定位手法（netstat 侧写，不抓包也能看）

每 0.3s 轮询 `netstat -ano`，对比游戏进程（连 `127.0.0.1:17891`）与内核进程（0dcloudCore）出站目标：

```
NEW  游戏 -> 127.0.0.1:17891          ← 游戏请求正常进了代理口
NEW  内核 -> 183.192.65.101:443       ← 内核却在直拨假 IP（SYN_SENT 后秒死）
END  内核 -> 183.192.65.101:443  存活320ms
```

**内核直拨已知假 IP = 该域名被判直连且 DNS 被污染**，一眼定位。对照组：经代理口手测站点主域全通，说明规则没坏，坏的是没进清单的域名。

### 解法

`pic.hfdqcn.cn` 加入清单（294 → 295 条）。生效后 mihomo 把域名交给节点远程解析，本地污染 DNS 不参与。注意 `mts.hhjd.mobi`（同站视频流主域，国内 CDN）**保持不加**，直连真实 IP 即可，加了反而绕道海外。

### 备份

改前快照：`shared_preferences.json.bak-apply-202612150024`。

---

## 九、排查用的一行命令（备查）

```bat
:: 看代理是否启用
reg query "HKCU\Software\Microsoft\Windows\CurrentVersion\Internet Settings" /v ProxyEnable

:: 看游戏最近的失败记录
powershell -NoProfile -Command "Get-Content 'D:\HentaiPark-0.15.6-87-windows-x64-portable-unsigned\data\logs\runtime.jsonl' -Tail 10"

:: 域名解析（判断是否被污染：多个域名指向同一 IP / 出现 1100:2200:3300:...:8800）
nslookup aihuangdou.com

:: 谁在监听 17891
netstat -ano -p tcp | findstr LISTENING | findstr 17891
```

---

## 十、无内容连通性预检（2026-12-15 新增）

连通性维护不需要把站点内容拉进诊断输出。`test/check-connectivity.mjs`（位于被 Git 忽略的 `test/`，重装后从 `D:\HentaiPark-backup\web-instance-2026-12-15\tools\` 取回）只输出网络层字段：DNS 解析对比、TCP/TLS 结果与延迟、HTTP 状态码。HTTP 响应在收到头之后立即断开，正文一字节不读，标题、图片、正文永不进入输出。

```powershell
# 全量域名清单（代理自动从 clients/web/.env 读取，值不回显）
node test/check-connectivity.mjs

# 只查若干域名
node test/check-connectivity.mjs --hosts aihuangdou.com,18comic.vip

# 匿名输出（AI 协助排障时推荐）：域名以 h001… 别名显示，
# 对照表写 test/connectivity-map.json，本地留存、勿粘贴进对话
node test/check-connectivity.mjs --anon

# 补充已知污染 IP（如案例一的 183.192.65.101），逐行写入 test/known_bad_ips.txt
```

判定速查：

| 判定 | 含义 | 动作 |
| --- | --- | --- |
| `需代理` | 直连失败，走代理返回 2xx/3xx | 域名加入 0dcloud 自定义代理清单 |
| `需代理+cf拦截` | 走代理返回 401/403/429/503 或 `cf-mitigated` | 连通已通，属无感交互框架范围，不是代理问题 |
| `fake-ip` | 系统解析到 198.18.0.0/15 等基准段 | TUN Fake-IP 接管，属常态，非污染 |
| `dns-mismatch` / `polluted?` | 系统 DNS 与 DoH 权威答案不符 / 多域名共享同一可疑落点 IP | 按案例一流程确认污染 |
| `known-bad-ip` | 命中 `test/known_bad_ips.txt` | 确认后加入代理清单 |

原则：诊断连通性时，日志按字段过滤（`site/action/code/reason/host`），抓包与输出只取状态码和响应头，不输出标题、正文、图片。**内容不进诊断管道，维护过程就不会被敏感内容中断。**

### 关于"内容审核中断"的分层

| 层 | 触发源 | 能否本地避免 | 做法 |
| --- | --- | --- | --- |
| 站点内容 | 标题、正文、图片进入诊断输出 | 能 | 本脚本结构上不读正文；日志按字段过滤 |
| 会话敏感串 | 域名清单、作品名等在对话中反复出现 | 能降低 | `--anon` 匿名输出；引用文件路径而非回显内容；对照表不粘贴进对话 |
| 服务商审核 | 模型 API 对整段输入/输出评分（如错误码 1301） | 不能关闭 | 高密度内容核对留在本地脚本完成，对话只谈判定与数量；持续干扰时考虑换策略匹配的模型或供应商 |
