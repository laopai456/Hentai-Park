# Web 架构详细设计

文中的 `apps/`、`packages/`、`scripts/` 均相对于 `clients/web/`。参见[插件协议](../SOURCE_API.md)和[验证方法](ACCEPTANCE.md)。

本文细化 [Web 设计准则](../design/WEB.md) 的进程、模块、数据流和生命周期，不改变单用户实例、多标签页和插件隔离边界。

## 进程边界

```text
Browser
  -> apps/web
  -> apps/api
       -> packages/domain-model
       -> packages/source-host -> apps/source-runner -> plugin
       -> apps/task-worker
       -> apps/browser-worker
```

- `apps/web` 只通过 HTTP/SSE API 访问数据。
- `apps/api` 负责会话、输入校验、事务、SourceCatalog、SourceOperations、媒体授权和错误映射。
- `apps/task-worker` 导出常驻 WorkerScheduler 和真实下载/订阅适配器，由同一实例的 runtime 装配，负责 outbox、文件恢复和 lease fencing；不依赖浏览器页面持续打开。
- `apps/source-runner` 是受 source-host 管理的独立 Node 子进程，通过逐行 JSON-RPC 接收调用；插件本身在受内存、CPU 和栈限制的 QuickJS 引擎中执行，不暴露 Node、进程环境和宿主文件系统。
- `apps/browser-worker` 导出按需的 Playwright 浏览器辅助服务，创建受控 Browser/Context/Page，负责验证、图片上传反搜和网页媒体辅助；不向插件或 Web 客户端暴露 CDP、Page 或任意脚本执行。
- `packages/domain-model` 不绑定数据库和运行时。
- `packages/source-contract` 是插件 manifest、能力和错误的唯一边界。

## 数据流

页面写操作先生成请求级 `requestKey`，API 在事务内校验、写入业务状态、追加 `domain_events`、追加 `event_outbox` 并保存幂等响应。worker 通过 lease generation 领取任务，执行结果再次校验 fencing 后更新任务和事件。浏览器通过 SSE 按全局 sequence 重放事件，BroadcastChannel 只负责低延迟 UI 通知。

读取内容的生产链是 `Web -> API -> SourceCatalog -> SourceHost -> source-runner -> plugin -> network broker`。发现和搜索调用真实插件，作品详情与章节保存稳定字段；音声目录通过真实分页产生稳定节点和可恢复进度。插件参数由运行时适配成冻结能力语义，Web 不按站点名写规则。搜索范围、游标、请求取消与来源失败状态必须贯通整条链，不能以缓存 SQL 查询或本地页面筛选替代真实来源查询。

封面、漫画、原生视频、音声与字幕由 SourceCatalog 生成会话绑定的 `authorizationId`。Web 只提交 `{source, resourceKey, authorizationId}` 申请短期 token；API 从服务器事实中刷新当前资源，并通过受 DNS 钉扎和权限约束的媒体代理返回数据。上游 URL、内联 HLS 密钥、上传图片及验证 HTML 不进入普通实体与日志。HLS 主清单、分段清单、分片和密钥继续使用同一授权链；子资源 URL 只包含不透明 ID。

站点安装/更新只接受受信索引中校验过 SHA-256 的包，权限变更和 minAppVersion 在宿主边界检查。安装日志的 prepared/committed/rolled_back 支持失败恢复；注册表中的插件路径相对当前插件目录重建。用户私有状态按源保存，账号状态须由插件真实确认，访问网页或取得 Cookie 不能直接作为登录成功证据。

Web 插件宿主支持feed分类、videos与webVideo并存、独立album及当次session媒体权限；不再以冻结子集拒绝合法插件。播放优先videos，仅UNSUPPORTED且声明双能力时转入webVideo；下载保持videos链。网页描述的当次导航/框架权限由服务端建立临时无来源Cookie的context。文章正文与完整相册均走对应真实插件方法，不以textChapter或频道订阅替代。

状态同步使用服务器实体版本判断是否重读，SSE sequence 仅用于全局重放，eventVersion 仅用于聚合事件流。每个浏览器标签页有独立 tabId 和连接生命周期，关闭标签页只终止页面资源。收藏、任务、订阅、账号、设置及主题以服务端提交结果为准，未提交表单和搜索草稿保留在当前标签页。

## 媒体链路

视频/音声/图片共用一条授权链。总图（`H` 为缓存命中点，改任何加载行为先在图上定位分支）：

```text
作品详情页 (apps/api/src/index.ts /works/:source/:workId 路由)
  -> catalog.prefetchChapterMedia -> media.issue + media.prewarm   # 首章 videos→master→变体→首片进旁路缓存
浏览器播放器 (apps/web/src/pages/reader-page.tsx)
  -> POST /api/v1/media/tokens            # 拿 token
  -> GET/HEAD /api/v1/media/:token        # master 清单（Inline HLS 时实例内存直出，回源 0；远程清单可缓存早退）
  -> GET /api/v1/media/:token?resource=   # 变体清单 / 分片 / 密钥 / MP4 Range
       apps/api/src/index.ts streamMediaFetch
       -> apps/api/src/media.ts MediaProxy.fetch -> fetchContent   # 分型见下
       -> grant.fetchResource (apps/api/src/catalog.ts)            # 镜像候选回退
       -> packages/source-host/src/index.ts fetchPinnedResource    # DNS 钉扎 + 手动重定向 + 快重试
       -> packages/source-host/src/proxy.ts pinnedProxyAgent       # 直连池 或 CONNECT 隧道池
            -> 出口：.env WEB_HTTP_PROXY -> 外部分流进程 -> 站点 CDN
```

### 路由接线（apps/api/src）

| 路由 | 行为 |
|---|---|
| `POST /media/tokens` | `catalog.authorize`（校验 authorizationId 的会话与工件指纹，按需回源刷新上游 URL）→ `media.issue` 签发 token |
| `GET/HEAD /media/:token`、`?resource=` | `streamMediaFetch` → `MediaProxy.fetch`；resource 必须是 `resourceIds` 里登记的不透明 ID |
| `POST /media/:token/renew`（content-routes.ts） | 滑动续期，不回源；播放器在过期前 15 秒自动续 |
| `GET/HEAD /media/direct/:authorizationId` | 图片免 token 直连；token 缓存到过期前 5 秒 |

回写浏览器仅白名单头：content-type/length/range/accept-ranges/cache-control/etag/last-modified。客户端断连由 `onRequest` 钩子的每请求 `AbortController`（raw aborted 或 reply close）传导为上游中止；授权撤销经 grantSignal 销毁响应。

### 授权链与清单改写

- `catalog.authorization` 签发 `authorizationId`（绑定 source+resourceKey+会话+插件工件指纹，1 小时）。`videos()` 的候选经 `apps/api/src/media-options.ts` `expandMediaOptions` 处理：把 master 清单展开成单变体清单（音频组 URI 重写、剥离字幕轨），上限 100 候选/1000 变体，按 RESOLUTION/BANDWIDTH 选 preferred。
- Inline HLS：master+密钥随 grant 下发（`grant.hls`），清单与密钥请求由实例内存直出，回源 0 次；约束 manifest ≤2MB、密钥 ≤32 个且各 16 字节。
- `media.issue` 把全部 URL 过 `validate`（HTTPS、无凭据、域名白名单、私网阻断）后登记进 `resourceSets`；token TTL 视频 2h/图片 30min，滑动续期上限 14.4h。
- 清单改写：逐行把上游 URI 经 `authorize()` 换成 `/api/v1/media/:token?resource=<id>`；24/7 直播的资源滑动窗口超过 25000 条时从头部淘汰 5000（清单类豁免）。
- 详情页预取：`GET /works/:source/:workId` 对视频/音声作品 fire-and-forget 触发 `catalog.prefetchChapterMedia`——解析首个章节 `videos()` → 授权 → `media.issue` 内部 token → `media.prewarm` 走链（master → 子清单 → KEY/MAP/首片）填 `playlistCache`/`segmentCache`，改写与真实播放请求共用 `rewritePlaylist`。缓存键=源|上游 URL 跨 token 共享，观看页挂载后的请求直接命中。走链同时解析 master 首个视频变体的 `RESOLUTION`，经 `nativeMedia` 随观看页载荷下发 `ratio` 字段，播放前框比例按「本地记忆 > 载荷提示」摆放（master 未声明 RESOLUTION 时无提示，需等真实元数据）。签发时刻预热不可行：hls.js 挂载即自动拉流，与浏览器依赖链同速起跑没有时间头寸，详情页与观看页之间的浏览间隙是唯一头寸。护栏：同一作品 10 分钟去重、新作品详情打开即中止上一个、任一步失败静默、MP4/附件/图片 grant 跳过。
- 透明刷新：回源 401/403/410 且未重试过 → `tryTransparentRefresh`（per-token singleflight）→ 重新授权换新 URL 追加进资源集，播放不断流；刷新失败且为 AUTH/CONFIG/BLOCKED/NOT_FOUND 时撤销整个资源。

### 请求分型（media.ts fetchContent 自上而下的分支）

1. **inline 直出**：字幕 VTT、内联图片、Inline HLS 清单与密钥。
2. **附件**（`AlbumResources`，album-resource.ts）：磁盘缓存预算 1GB、单文件 ≤512MB，key=sha256(源+纪元+cacheKey+size)；下载经 singleflight+串行队列，128KiB 分块向插件取 base64，`.part` 临时文件 fsync 后原子改名；预算内**未命中时立即按需流式起播（128KiB 对齐块直读）并同时后台落盘**，落盘由会话/源撤销信号中止；文件超过预算时纯流式直读不落盘。
3. **图片**：singleflight 去重 → 内存 LRU（96MB/256 条/1h，单图 >6MB 不进内存）→ 磁盘 LRU（`cache/images`，设置默认 1024MB）→ `decodeImage` 解密；并发槽全局默认 12（设置 2-24）+ 单主机 `max(4, N/2)`。
4. **MP4 moov 缓存**：Range GET 且响应 ≤2MiB 才缓存（32MB/64 条/10min）。
5. **分片缓存命中**：无 Range 的完整 GET，键=源+上游 URL。
6. **清单缓存早退**：登记在册的清单 URL 且缓存条目标记 `long`（master 或含 `#EXT-X-ENDLIST` 的 VOD，写缓存时判定）且新鲜期内，直接按缓存原文重跑改写返回、不回源；直播媒体清单（30s、无标记）不早退，保持逐次回源跟随。
7. **回源**：`fetchPinnedResource`（媒体不经 NetworkBroker/Cookie jar），响应头阶段 1 次 250ms 快重试（408/502/503/504 与网络错误；流开始后不可重试）。
8. **3xx 一律 502**（重定向已在 source-host 内手动跟随并做跨域校验）；401/403/410 走透明刷新一次。
9. **清单**：`playlistCache` 存上游原文（64 条、键=源+URL，跨 token 共享）；master/VOD 10 分钟且参与早退，直播 30 秒仅免 body 重复读取；命中后按当前 token 重跑改写（改写输出内嵌资源 ID，绝不能缓存输出，改写逻辑统一在 `rewritePlaylist`）；未命中读流（≤2MB，须 `#EXTM3U` 开头）。
10. **分片 tee 回填**：200 且无 Range 时 `body.tee()`——客户端分支原速转发不拖首字节，后台分支聚合成缓存（单条 16MB 上限，中断/撤销丢弃半截）。
11. **信封嗅探**（hls-resource.ts `unwrapMediaResponse`）：读 192 字节前缀；PNG 魔数=加密信封，交给 `createHlsResourceUnwrapStream`（source-host hls-envelope.ts）**流式解包**——块头边收边解析、找到 roUd 即流式 inflate（上限 64MiB/maxBytes），首个解出块嗅探类型（TS/fMP4/ADTS）后即出首字节；普通流 pull-through 转发，已知分片纠正 text/html 误标。

### 出口与连接（proxy.ts）

- `.env` 的 `WEB_HTTP_PROXY` 经 `scripts/runtime.mjs` 读入 `configureHttpProxy`；重配时销毁全部池化 agent。直连走共享 keep-alive agent（maxSockets 64/空闲 16）。
- 代理走池化 agent，键=出口+目标主机端口+钉扎 IP（keep-alive，每主机 16/空闲 8，lifo）；`createConnection` = CONNECT 隧道（目标主机名交代理解析，30s）+ `tls.connect`（SNI 与证书校验按目标主机名，ALPN http/1.1）。隧道不绑定单请求的取消信号——单请求中止只销毁自己占用的连接。
- `proxy-remote` 哨兵地址=目标由代理解析（跳过本地 DNS 与私网校验）；否则 DNS 钉扎且私网目标一律 BLOCKED。
- 使用方：媒体/图片（`fetchPinnedResource`）、provider 流（`requestPinnedStream`，90s 总超时/8MB 上限/禁重定向与 upgrade）、chat 网络、browser-worker 隧道（直用 `connectPinnedTunnel`）。

### 浏览器侧（apps/web/src）

- 挂载：`format` 提示直挂跳过探测；缺失时 HEAD 探测 content-type 并与 hls.js 模块加载并行；HLS 且浏览器非原生支持走 hls.js，否则 MP4 直链（video `preload="auto"`）。
- hls.js（hls.ts）：缓冲目标 60s/90MB（上限 120s）、按画面尺寸封顶码率、`startFragPrefetch`；瞬断重试 500ms 起步 8s 封顶（分片 6 次、清单 2 次）；XHR 白名单 `/api/v1/media/` 与离线包路径。
- 授权：`useMediaGrant` 拿 token，过期前 15 秒 renew，`changed` 时重挂。
- 下一集预取（media-prefetch.ts）：每 4 秒轮询，条件=已播过 max(10s, 15%) 且缓冲余量 >15s 且未暂停；预取链=授权→清单→首个变体→开头约 16s 分片（≤8 片/24MB），**必须读完整分片**——实例会把客户端断连传导为上游中止，半途断开填不进缓存；MP4 只暖授权不取字节（浏览器 Range 字符串与预取不一致，取了必 miss）。每目标章一次，失败静默。
- 自动连播：自然播完且本集真实播放过才换集，跨集自动续播。

### 参数旋钮表

改任何加载参数先查本表，改完同步更新：

| 环节 | 参数 | 位置 |
|---|---|---|
| hls.js 缓冲 | maxBufferLength 60s、maxBufferSize 90MB、maxMaxBufferLength 120s、capLevelToPlayerSize | `apps/web/src/hls.ts` |
| hls.js 瞬断重试 | 分片 6 次 / 清单 2 次，500ms 起步、8s 封顶 | `apps/web/src/hls.ts` |
| 下一集预取 | 余量 >15s 触发；约 16s/≤8 片/24MB，读完整分片 | `apps/web/src/media-prefetch.ts` |
| 代理连接池 | keep-alive，每目标主机 16/空闲 8；直连全局 64/空闲 16；CONNECT 与 TLS 30s | `packages/source-host/src/proxy.ts` |
| 媒体回源快重试 | 响应头阶段 1 次 250ms（408/502/503/504 与网络错误） | `packages/source-host/src/index.ts` |
| 播放列表缓存 | 上游原文，键=源+URL 跨 token 共享；master/VOD 10 分钟且新鲜期早退免回源（标记 long）、直播 30 秒仅免 body 重读；64 条 | `apps/api/src/media.ts` |
| 详情页预取 | 子清单 ≤6 并行暖、首片组 ≤3（KEY/MAP/首片，取首个视频变体）；解析 RESOLUTION 随载荷下发 ratio；同作品 10 分钟去重、新详情中止旧任务 | `apps/api/src/media.ts prewarm`、`catalog.ts prefetchChapterMedia` |
| 分片旁路缓存 | tee 回填，96MB/128 条/10min，单条 16MB，键=源+URL | `apps/api/src/media.ts` |
| MP4 moov 缓存 | Range ≤2MiB，32MB/64 条/10min | `apps/api/src/media.ts` |
| 图片缓存与并发 | 内存 96MB/256 条/1h + 磁盘默认 1024MB + singleflight；并发全局默认 12（2-24）、单主机 max(4, N/2) | `apps/api/src/media.ts`、`index.ts` |
| 附件下载 | 预算 1GB、单文件 ≤512MB、128KiB 分块；未命中先流式起播+后台落盘，超预算纯流式 | `apps/api/src/album-resource.ts` |
| 信封解包 | 流式（`createHlsResourceUnwrapStream`），块 ≤64MiB、输出 ≤maxBytes | `packages/source-host/src/hls-envelope.ts` |
| 媒体总超时 | 150s 兜底（卡死由 30s socket 空闲检测）；图片 30s；provider 流 90s/8MB | `apps/api/src/media.ts`、`source-host/src/stream.ts` |
| Inline HLS 约束 | manifest ≤2MB、密钥 ≤32 个×16 字节；候选 ≤100/变体 ≤1000 | `apps/api/src/media.ts`、`media-options.ts` |

### 安全边界与已知慢点

安全边界：所有缓存键绑定授权链校验后的上游 URL，命中前必须先通过授权链检查；分片缓存回填在授权撤销（连接中止）时自然丢弃半截数据；上游 URL 与内联密钥不进入普通实体和日志，子资源 URL 只含不透明 ID；重定向在 source-host 手动跟随并做域名校验；媒体路径不带 Cookie jar（凭据由插件经 mediaContext/授权链供给）。

已知慢点（12-24 详情页预取后剩余）：详情→播放间隙内（VOD 清单 10 分钟/分片 10 分钟 TTL 内）master、变体清单与首片全部缓存命中，冷启动首帧≈本地往返；间隙超 TTL 退化为逐段回源。签发（token）时刻预热不可行——hls.js 挂载即自动拉流，实例侧与浏览器依赖链同速起跑无时间头寸，已定案不采用。剩余：首片完全冷读 TTFB ~430ms 为出口链路物理往返（吞吐余量 >12×、带宽非瓶颈）；只暖首个视频变体的首片，hls.js ABR 选中其他码率时该变体首片仍回源；音声轨只暖清单不暖分片；MP4 路径未动（moov 预取待评估）；分片实例侧并发槽与优先级维持暂缓（实测 hls.js 自身并发低、余量充足）。

## 生命周期

唯一生产装配入口是 `scripts/start-web.mjs -> scripts/runtime.mjs`，由 `pnpm start` 和 Windows 启动脚本调用。`apps/api/src/index.ts` 只构造 API，不单独创建另一套生产进程。构建通过 `pnpm build` 按依赖顺序生成运行包、QuickJS 使用的浏览器 polyfill 和前端静态产物；Vite dev 入口同样装配真实 runtime，并代理 `/api` 与 `/health`。

runtime 依次验证模式与监听地址，建立 DATA_DIR/DOWNLOAD_DIR 和实例密钥，加载插件注册表及安装日志并恢复未提交安装，初始化数据库迁移和当前注册状态，再装配 catalog、浏览器辅助、后台调度器及静态页面。worker 完成启动扫描后才监听 HTTP。Local 默认回环与端口 8787；Server 要求显式监听地址和实例凭据，默认允许来自私网和回环的同源 HTTP 直连。可指定单一 HTTP 私网来源或 HTTPS 代理来源，只有 HTTPS 使用 Secure Cookie。`/health` 实际查询数据库并检查 worker，未运行不能返回 ready；浏览器环境另在诊断中区分可用与不可用。

关闭时停止新扫描，向活动下载与订阅发送取消信号，等待有界回调，释放租约、浏览器和 source-runner，最后关闭 SQLite。崩溃恢复依赖未完成任务、删除意图、文件 hash/checkpoint、未发布 outbox 和租约 generation。下载物理路径按当前 DOWNLOAD_DIR 与稳定任务身份计算，Windows 绝对引用不会在 Linux 中照搬执行；完整目录迁移与只含元数据的 JSON 备份分别处理。

## 发布依赖和证据

Fastify、QuickJS、tough-cookie、source-host、source-runtime 以及 Playwright 属于生产运行依赖。Playwright npm 包与浏览器可执行文件是两项独立条件：安装包不代表 Chromium 已安装，生产镜像必须带所需浏览器和系统库，或显式配置可执行路径。React 与 hls.js 被前端构建；TypeScript、Vite、esbuild 及构建 polyfill 所用的 core-js-pure、fast-text-encoding、linkedom 属于构建工具。当前 Dockerfile 复制构建结果和依赖树，不能据此宣称镜像已经移除全部开发依赖。

构建和类型检查验证产物可生成，不能证明浏览器、插件、媒体与持久化功能。真实页面测试、API 注入、独立进程、文件字节、数据库重启与数据目录迁移分别验证各自路径；凭据、站点挑战或平台条件未覆盖时保留明确的未验证项。全部测试文件和产物位于根目录 `test/`，始终不进入 Git 跟踪。发布结论以[验收边界](ACCEPTANCE.md) 的完整验收为准。
