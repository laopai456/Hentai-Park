package com.hentaipark.hentai_park

import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext

import androidx.activity.compose.BackHandler
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.combinedClickable
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.*
import androidx.compose.material3.pulltorefresh.PullToRefreshBox
import androidx.compose.runtime.*
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.platform.LocalConfiguration
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import kotlinx.coroutines.CancellationException
import org.json.JSONArray
import org.json.JSONObject
import uniffi.park_ffi.*

internal fun JSONArray?.objects(): List<JSONObject> =
    if (this == null) emptyList() else List(length()) { optJSONObject(it) }.filterNotNull()

internal val domainNames = mapOf("feed" to "吃瓜", "gallery" to "三次元美图", "illustration" to "二次元美图",
    "doujin" to "本子", "anime" to "里番", "jav" to "JAV", "adult" to "成人视频", "shortvideo" to "短视频",
    "aiDrama" to "AI短剧", "recording" to "录播", "live" to "直播", "asmr" to "音声", "novel" to "小说",
    "tavern" to "酒馆", "onlineGame" to "在线游戏", "game" to "游戏资源", "other" to "创作社区")

internal fun JSONObject.isOrdinarySite(): Boolean =
    !optBoolean("rankingOnly") && !optBoolean("metadata") && !optBoolean("reverseOnly") && (optBoolean("feed") || optBoolean("search") || optBoolean("unavailable"))

internal fun JSONObject.hasMetadataFor(domain: String): Boolean {
    if (!optBoolean("metadata") && !(optBoolean("rankingOnly") && optBoolean("metadataDetail"))) return false
    if (optString("category") == domain) return true
    val categories = optJSONArray("rankingCategories") ?: return false
    return (0 until categories.length()).any { categories.optString(it) == domain }
}

internal fun sourceMessage(e: Exception) = when (e) {
    is SourceFailure.ConfirmationRequired -> "站点需要在浏览器中确认后访问"
    is SourceFailure.FirewallBlocked -> "站点拒绝了当前网络的访问，请更换网络或代理后重试"
    is SourceFailure.AccessDenied -> "访问受限，请在原站检查权限"
    is SourceFailure.NotFound -> "内容不存在或已被删除"
    is SourceFailure.Unsupported -> "不支持此操作"
    is SourceFailure.Timeout, is SourceFailure.ReceiveTimeout -> "请求超时"
    is SourceFailure.Network, is SourceFailure.Connection -> "网络连接失败"
    is SourceFailure.LoginRequired -> "这个站点需要登录后才能浏览"
    is ManualReadDismissed -> if (e.reviewed) "请核对原站操作结果" else "已取消"
    else -> "站点加载失败，请重试"
}

@Composable
internal fun UseReaderToolbar() {
    val change=LocalReaderToolbar.current
    DisposableEffect(change) {
        change?.invoke(true)
        onDispose { change?.invoke(false) }
    }
}

private val LocalReaderToolbar=staticCompositionLocalOf<((Boolean)->Unit)?> { null }

private val LocalDetailActions = compositionLocalOf<MutableState<(@Composable () -> Unit)?>?> { null }

@Composable
internal fun DetailBarActions(content: @Composable () -> Unit) {
    val slot = LocalDetailActions.current
    if (slot == null) {
        Row(Modifier.fillMaxWidth(), horizontalArrangement=Arrangement.End) { content() }
    } else {
        val latest = rememberUpdatedState(content)
        DisposableEffect(slot) {
            val actions: @Composable () -> Unit = { latest.value() }
            slot.value = actions
            onDispose { if (slot.value === actions) slot.value = null }
        }
    }
}

@Composable
internal fun Discovery(store: ProgressStore, prefs: ReaderPreferences, initialSource: String?, initialId: String?, initialEpisode:String?=null, initialAggregate:Boolean=false, searchDomain:String="", initialPreview:JSONObject?=null, initialSpecial:String="", manageSites:()->Unit, enterDomain:(String)->Unit, leave: () -> Unit) {
    val context = LocalContext.current
    var sources by remember { mutableStateOf<List<JSONObject>?>(null) }
    var failed by remember { mutableStateOf(false) }
    var attempt by remember { mutableIntStateOf(0) }
    var source by rememberSaveable { mutableStateOf(initialSource) }
    var id by rememberSaveable { mutableStateOf(initialId) }
    var preview by remember { mutableStateOf(initialPreview) }
    val directoryList = rememberLazyListState()
    val accounts = remember { mutableStateMapOf<String,SiteAccount>() }
    var optionsSite by rememberSaveable { mutableStateOf<String?>(null) }
    var promptManaged by rememberSaveable { mutableStateOf(false) }
    var initialFeed by rememberSaveable { mutableStateOf<String?>(null) }
    var dedicatedSearch by rememberSaveable { mutableStateOf(false) }
    var randomSite by rememberSaveable { mutableStateOf<String?>(null) }
    var randomResult by rememberSaveable { mutableStateOf(false) }
    val domain = searchDomain
    var aggregate by rememberSaveable {mutableStateOf(initialAggregate)}
    var reverse by rememberSaveable {mutableStateOf(initialSpecial=="图片反搜")}
    var special by rememberSaveable {mutableStateOf(initialSpecial.takeIf { it=="排行榜" || it=="搜索作品资料" }.orEmpty())}
    var metadataInput by rememberSaveable(stateSaver = androidx.compose.ui.text.input.TextFieldValue.Saver) {
        mutableStateOf(androidx.compose.ui.text.input.TextFieldValue())
    }
    var metadataSearch by rememberSaveable { mutableStateOf<String?>(null) }
    val domains = remember(prefs.domainOrder) {
        discoveryDomains(prefs.domainOrder,"all","all")
    }
    fun up() {
        if (optionsSite != null) optionsSite=null
        else if (randomSite != null || randomResult) {
            randomSite=null; randomResult=false; id=null; preview=null; source=null
        }
        else if(reverse){ if(initialSpecial=="图片反搜") leave() else reverse=false }
        else if(aggregate && source==null) { if(initialAggregate) leave() else aggregate=false }
        else if (source==null && metadataSearch!=null) metadataSearch=null
        else if (source==null && special.isNotEmpty()){ if(initialSpecial==special) leave() else special="" }
        else if (initialId != null || source == null || (initialSource != null && id == null)) leave()
        else if (id != null) { id = null; preview = null }
        else { source = null; initialFeed=null; dedicatedSearch=false }
    }
    BackHandler(onBack = ::up)
    val dispatcher=androidx.activity.compose.LocalOnBackPressedDispatcherOwner.current?.onBackPressedDispatcher
    LaunchedEffect(attempt) {
        if (initialSource != null) return@LaunchedEffect
        failed = false
        try { sources = JSONArray(sourceCall(context, prefs.proxy) { s,r -> s.discoverySources(r) }).objects() }
        catch (e: CancellationException) { throw e }
        catch (_: Exception) { failed = true }
    }
    var readerToolbar by remember { mutableStateOf(false) }
    val changeToolbar=remember { { active:Boolean -> readerToolbar=active } }
    optionsSite?.let { key ->
        SourceOptions(key,prefs,promptManaged=promptManaged){accounts.remove(key);optionsSite=null;promptManaged=false}
        return
    }
    val toolbarActions = remember { mutableStateOf<(@Composable () -> Unit)?>(null) }
    CompositionLocalProvider(LocalReaderToolbar provides changeToolbar, LocalDetailActions provides toolbarActions.takeUnless { readerToolbar }) {
    Column(Modifier.fillMaxSize().systemBarsPadding()) {
        if(!readerToolbar)Row(Modifier.fillMaxWidth(), verticalAlignment=androidx.compose.ui.Alignment.CenterVertically) {
            IconButton(onClick = { if(dispatcher!=null)dispatcher.onBackPressed() else up() }) {
                Icon(painterResource(R.drawable.back_action),prefs.tr("返回"))
            }
            if (source == null) Text(prefs.tr(if(reverse)"图片反搜" else if(aggregate)"搜索" else special.ifEmpty{"全部站点"}),Modifier.weight(1f),style=MaterialTheme.typography.headlineSmall,fontFamily=FontFamily.Serif)
            if(source==null && !reverse && !aggregate && special.isEmpty())
                TextButton(onClick=manageSites){Text(prefs.tr("站点管理"))}
            toolbarActions.value?.let { actions ->
                Spacer(Modifier.weight(1f))
                actions()
            }
        }
        val key = source
        if (key != null) {
            key(key) { SiteBrowser(store, prefs, key, id, preview,initialEpisode,catalog=sources.orEmpty(),
                initialFeed=initialFeed,dedicatedSearch=dedicatedSearch) { item -> preview = item; id = item.getString("id") } }
            return@Column
        }
        if (failed) { Failure("站点加载失败，请重试",prefs::tr) { attempt++ }; return@Column }
        val baseline = sources ?: run { CircularProgressIndicator(); return@Column }
        val catalog = remember(baseline,prefs.displayOrder.results) { prefs.displayOrder.apply(baseline) }
        randomSite?.let { selected ->
            val row=catalog.find { it.optString("key")==selected }
            val reader=rememberSiteReader(prefs)
            var problem by remember(selected){mutableStateOf<String?>(null)}
            var retry by remember(selected){mutableIntStateOf(0)}
            LaunchedEffect(selected,retry) {
                problem=null
                try {
                    suspend fun reference(method:BrowseMethod,args:JSONArray):String {
                        val raw=reader.read(context,prefs.proxy){s,r->s.browse(selected,method,args.toString(),r)}
                        val value=org.json.JSONTokener(raw).nextValue()
                        val text=when(value){is String->value;is Number->value.toString();else->""}
                        require(text.isNotBlank() && text.length<=4096 && text.none { it.code<32 })
                        return text
                    }
                    val ref=reference(BrowseMethod.RANDOM,JSONArray().put(JSONObject()))
                    val target=if(row?.optBoolean("resolveLink")==true)reference(BrowseMethod.RESOLVE_LINK,JSONArray().put(ref)) else ref
                    randomResult=true; randomSite=null; id=target; source=selected
                } catch(e:CancellationException){throw e}
                catch(e:Exception){problem=sourceMessage(e)}
            }
            problem?.let { SourceReadFailure(selected,it,prefs){retry++} } ?: CircularProgressIndicator()
            return@Column
        }
        if(reverse){ReverseSearch(store,prefs,catalog);return@Column}
        if(aggregate){
            AggregateSearch(store,prefs,catalog.filter{it.optBoolean("search") && !it.optBoolean("metadata") && it.optString("category") in prefs.homeDomains},initialDomain=domain,referenceSites=catalog)
            return@Column
        }
        if(special=="排行榜"){
            Rankings(store,prefs,baseline,catalog,domain)
            return@Column
        }
        if(special.isNotEmpty()){
            val scoped=special=="搜索作品资料"
            val sites=baseline.filter { if(scoped) it.hasMetadataFor(domain) else it.optBoolean("metadata") }
            val keyword=metadataSearch
            if (keyword!=null) {
                AggregateSearch(store,prefs,catalog.filter { it.optBoolean("metadata") && !it.optBoolean("rankingOnly") &&
                    it.optBoolean("search") },keyword,searchLabel="搜索作品资料",initialDomain=domain,referenceSites=emptyList())
                return@Column
            }
            if(sites.isEmpty()) {
                Text(prefs.tr("没有启用的资料插件"), Modifier.padding(16.dp))
                Text(prefs.tr("在站点管理中启用或安装资料插件"), Modifier.padding(horizontal=16.dp))
            } else if(scoped) {
                SearchField(metadataInput,{metadataInput=it},emptyList(),prefs,false,
                    label=if(domain=="jav") "搜索番号、作品名或演员" else "搜索作品名、标签或作者") { term,_ ->
                    if(term.isNotBlank()) metadataSearch=term
                }
            }
            LazyColumn(state=directoryList){items(sites,key={it.getString("key")}){site->
                ListItem(headlineContent={Text(site.optString("name",site.getString("key")))},modifier=Modifier.clickable{source=site.getString("key")})
            }}
            return@Column
        }
        Row(
            modifier = Modifier
                .fillMaxWidth()
                .horizontalScroll(rememberScrollState())
                .padding(horizontal = ParkGap.page, vertical = 4.dp),
            horizontalArrangement = Arrangement.spacedBy(ParkGap.s),
        ) {
            ParkCapsuleChip(label = prefs.tr("搜索"), selected = false, onClick = { aggregate = true }, leadingIcon = R.drawable.search_action, isTab = false)
            if (catalog.any { it.optBoolean("rankings") }) {
                ParkCapsuleChip(label = prefs.tr("排行榜"), selected = false, onClick = { special = "排行榜" }, leadingIcon = R.drawable.ranking_action, isTab = false)
            }
            if (catalog.any { it.optBoolean("metadata") }) {
                ParkCapsuleChip(label = prefs.tr("作品资料"), selected = false, onClick = { special = "作品资料" }, isTab = false)
            }
            if (catalog.any { it.optBoolean("reverse") }) {
                ParkCapsuleChip(label = prefs.tr("图片反搜"), selected = false, onClick = { reverse = true }, leadingIcon = R.drawable.image_search_action, isTab = false)
            }
        }
        val ordinary = catalog.filterNot {
            it.optBoolean("metadata") || it.optBoolean("rankingOnly") || it.optBoolean("reverseOnly")
        }.groupBy { it.optString("category") }
        var saveFailure by remember { mutableStateOf(false) }
        var opening by remember { mutableStateOf(false) }
        val navScope = rememberCoroutineScope()
        if (saveFailure) Text(prefs.tr("保存失败，请重试"), Modifier.padding(horizontal = 12.dp))
        LazyColumn(state=directoryList) {
            (domains + ordinary.keys.filterNot { it in domains }).forEach { category ->
                val rows = ordinary[category].orEmpty()
                if (rows.isNotEmpty()) {
                    item(key = "domain/"+category) {
                        Row(Modifier.fillMaxWidth().padding(horizontal=16.dp), verticalAlignment=androidx.compose.ui.Alignment.CenterVertically) {
                            Text(prefs.tr(domainNames[category] ?: "站点"), Modifier.weight(1f), style=MaterialTheme.typography.titleMedium)
                            if (category in domains) TextButton(enabled=!opening, onClick={
                                opening = true
                                navScope.launch {
                                    try {
                                        if (category !in prefs.homeDomains) prefs.setHomeScope("all","all")
                                        enterDomain(category)
                                    } catch (_:StorageException) { saveFailure = true }
                                    finally { opening = false }
                                }
                            }) { Text(prefs.tr("进入域")) }
                        }
                    }
                    items(rows, key={it.getString("key")}) { site ->
                        val siteKey=site.getString("key")
                        DirectorySiteRow(site,prefs,accounts,open={source=siteKey},settings={promptManaged=it;optionsSite=siteKey},
                            search={dedicatedSearch=true;source=siteKey},ranking={initialFeed=it;source=siteKey},
                            random={randomSite=siteKey})
                    }
                }
            }
        }
    }
    }
}

@Composable
private fun DirectorySiteRow(site:JSONObject,prefs:ReaderPreferences,accounts:MutableMap<String,SiteAccount>,
                             open:()->Unit,settings:(Boolean)->Unit,
                             search:()->Unit,ranking:(String)->Unit,random:()->Unit) {
    val context=LocalContext.current
    val key=site.getString("key")
    val name=(site.opt("name") as? String)?.takeIf(String::isNotBlank) ?: key
    var menu by remember { mutableStateOf(false) }
    val account=accounts[key]
    LaunchedEffect(menu,key) {
        if((menu || account==null) && site.optBoolean("accountStatus")) try {
            accounts[key]=sourceCall(context,prefs.proxy){s,r->s.siteAccount(key,r)}
        } catch(e:CancellationException){throw e} catch(_:Exception){ /* 保留最近一次确认的状态。 */ }
    }
    val needsAccount=site.optBoolean("accountRequired") && account?.loggedIn!=true
    val status=when {
        site.optBoolean("unavailable")->prefs.tr("站点加载失败，请重试")
        account?.loggedIn==true->account?.name?.takeIf(String::isNotBlank)?.let{prefs.tr("已登录：{name}",mapOf("name" to it))} ?: prefs.tr("已登录")
        needsAccount->prefs.tr("需要登录")
        else->null
    }
    val description=listOfNotNull(status,site.opt("description") as? String).filter(String::isNotBlank).joinToString(" · ")
    ListItem(headlineContent={Text(name)},leadingContent={SiteMark(key,site,prefs,36.dp)},
        supportingContent=description.takeIf(String::isNotEmpty)?.let { {Text(it,maxLines=1,overflow=androidx.compose.ui.text.style.TextOverflow.Ellipsis)} },
        modifier=Modifier.combinedClickable(onClick=open,onLongClick={settings(false)}),
        trailingContent={Box {
            IconButton(onClick={menu=true}){Icon(painterResource(R.drawable.more_action),prefs.tr("更多"))}
            DropdownMenu(expanded=menu,onDismissRequest={menu=false}) {
                if(site.optBoolean("search"))DropdownMenuItem({Text(prefs.tr("在此站点搜索"))},{menu=false;search()})
                if(prefs.dataSavingMode!="super") {
                    (site.opt("rankFeed") as? String)?.let {feed->DropdownMenuItem({Text(prefs.tr("排行"))},{menu=false;ranking(feed)})}
                    if(site.optBoolean("random"))DropdownMenuItem({Text(prefs.tr("随机一部"))},{menu=false;random()})
                }
                if(needsAccount)DropdownMenuItem({Text(prefs.tr("登录或配置账号"))},{menu=false;settings(true)})
                DropdownMenuItem({Text(prefs.tr("站点设置"))},{menu=false;settings(false)})
            }
        }})
}

@Composable
private fun SiteAccountStrip(source: String, manifest: JSONObject, prefs: ReaderPreferences, signedIn: () -> Unit) {
    val context = LocalContext.current
    var open by rememberSaveable(source) { mutableStateOf(false) }
    var revision by remember(source) { mutableIntStateOf(0) }
    val account by produceState<SiteAccount?>(null, source, revision) {
        if (manifest.optJSONObject("capabilities")?.optBoolean("status") == true) {
            value = try { sourceCall(context, prefs.proxy) { service, request -> service.siteAccount(source, request) } }
            catch (cancel: CancellationException) { throw cancel }
            catch (_: Exception) { null }
        }
    }
    val loggedIn = account?.loggedIn == true
    val message = if (loggedIn) account?.name?.takeIf { it.isNotBlank() } ?: prefs.tr("已登录")
        else prefs.tr(if (manifest.optJSONObject("account")?.optBoolean("required") == true) "这个站点需要登录后才能浏览" else "登录后可使用原站账号功能")
    Row(Modifier.fillMaxWidth().padding(horizontal = 16.dp), verticalAlignment = androidx.compose.ui.Alignment.CenterVertically) {
        Text(message, Modifier.weight(1f), style = MaterialTheme.typography.bodySmall, maxLines = 2,
            overflow = androidx.compose.ui.text.style.TextOverflow.Ellipsis)
        if (loggedIn) OutlinedButton(onClick = { open = true }) { Text(prefs.tr("账号管理")) }
        else Button(onClick = { open = true }) { Text(prefs.tr("登录")) }
    }
    if (open) {
        val close: () -> Unit = {
            open = false
            revision++
        }
        androidx.compose.ui.window.Dialog(onDismissRequest = close,
            properties = androidx.compose.ui.window.DialogProperties(usePlatformDefaultWidth = false)) {
            Surface(Modifier.fillMaxSize()) {
                SourceOptions(source, prefs, onSignedIn = { close(); signedIn() }, openLogin = !loggedIn, leave = close)
            }
        }
    }
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
internal fun SiteBrowser(store:ProgressStore, prefs:ReaderPreferences, source:String, id:String?, preview:JSONObject?, initialEpisode:String?=null,catalog:List<JSONObject> = emptyList(), initialSearch:String="", chart:RankingBoard?=null, chartOptions:String="{}", openChartSearch:((String)->Unit)?=null, chartDetails:((JSONObject)->Unit)?=null, metadataView:Boolean=false, metadataContext:JSONObject?=null, initialFilters:String="{}", searchLink:String?=null, initialFeed:String?=null, dedicatedSearch:Boolean=false, initialResults:SearchFirstPage?=null, initialShowBlocked:Boolean=false, initialHidePreviews:Boolean=false, chartShowBlocked:Boolean=false, postTarget:String?=null, linkHeader:(@Composable () -> Unit)?=null, linkTranslation:Boolean=false, select:(JSONObject)->Unit) {
    val context=LocalContext.current
    val siteReader = rememberSiteReader(prefs)
    var manifest by remember { mutableStateOf<JSONObject?>(null) }
    var images by remember { mutableStateOf<SourceImages?>(null) }
    var error by remember { mutableStateOf<String?>(null) }
    var reload by remember { mutableIntStateOf(0) }
    LaunchedEffect(source,reload) {
        error=null
        manifest=null
        var acquired:SourceImages?=null
        var stage=RuntimeJournal.Event.SourceManifest
        try {
            val loaded=chart?.manifest ?: JSONObject(sourceCall(context,prefs.proxy){s,r->s.sourceManifest(source,r)})
            loaded.getJSONObject("capabilities")
            stage=RuntimeJournal.Event.SourceImages
            sourceCall(context,prefs.proxy){s,r->acquired=s.sourceImages(source,store,r)}
            images=acquired
            manifest=loaded
            kotlinx.coroutines.awaitCancellation()
        } catch(e:CancellationException){throw e}
        catch(e:Exception){RuntimeJournal.sourceFailure(stage,e); error=sourceMessage(e)}
        finally { images=null; acquired?.close() }
    }
    error?.let { Failure(it,prefs::tr){reload++};return }
    val site=manifest ?: run { CircularProgressIndicator(); return }
    if(chart==null && (site.optBoolean("metadataOnly") || metadataView)) {
        MetadataPage(store,prefs,source,id,preview,site,catalog,initialSearch,metadataContext,images)
        return
    }
    val feeds=remember(site,chart){if(chart!=null)emptyList() else site.optJSONArray("feeds").objects()}
    val boards=remember(site){site.optJSONArray("rankings").objects()}
    val copy=remember(site){CopyCatalog(prefs.copy.locale(), site.optJSONObject("i18n")?.toString())}
    DisposableEffect(copy){onDispose{copy.close()}}
    val capabilities=site.getJSONObject("capabilities")
    val subscription=site.optJSONObject("subscription")
    val hasSubscriptionEntry=id==null && capabilities.optBoolean("subscription") && chart==null && searchLink==null &&
        !dedicatedSearch && initialSearch.isEmpty() && postTarget==null && !metadataView && prefs.dataSavingMode!="super"
    var joined by rememberSaveable(source) { mutableStateOf<Boolean?>(null) }
    if (hasSubscriptionEntry && feeds.isEmpty()) {
        SubscriptionSource(store,prefs,source,site,false)
        return
    }
    if (hasSubscriptionEntry && joined!=null) {
        androidx.compose.ui.window.Dialog(onDismissRequest={joined=null},
            properties=androidx.compose.ui.window.DialogProperties(usePlatformDefaultWidth=false)) {
            Surface(Modifier.fillMaxSize()) {
                SubscriptionSource(store,prefs,source,site,joined==true) { joined=null }
            }
        }
    }
    var input by rememberSaveable(stateSaver = androidx.compose.ui.text.input.TextFieldValue.Saver) {
        mutableStateOf(androidx.compose.ui.text.input.TextFieldValue(initialSearch))
    }
    var query by rememberSaveable { mutableStateOf(initialSearch) }
    var needsFocus by rememberSaveable { mutableStateOf(dedicatedSearch) }
    var keywords by rememberSaveable { mutableStateOf(ArrayList(initialResults?.terms.orEmpty())) }
    var firstPage by remember { mutableStateOf(initialResults) }
    var board by rememberSaveable { mutableStateOf(false) }
    var feed by rememberSaveable { mutableStateOf(chart?.key ?: initialFeed ?: site.optString("defaultFeed").takeIf { f->feeds.any{it.optString("key")==f} }
        ?: feeds.firstOrNull()?.optString("key") ?: boards.firstOrNull()?.optString("key").orEmpty()) }
    var useInitialFilters by rememberSaveable { mutableStateOf(JSONObject(initialFilters).length() > 0) }
    val searchOnly=dedicatedSearch || (postTarget==null && prefs.dataSavingMode=="super" && chart==null && searchLink==null && !metadataView)
    val searching = query.isNotEmpty() || useInitialFilters || searchOnly
    val ranking = postTarget == null && !searching && (board || feeds.isEmpty() && boards.isNotEmpty())
    val metadata=metadataView || site.optBoolean("metadataOnly")
    val method=when {
        postTarget != null -> BrowseMethod.SUBSCRIPTION_POSTS
        searchLink != null -> BrowseMethod.SEARCH_LINK
        searching && metadata && !capabilities.optBoolean("search") -> BrowseMethod.METADATA_SEARCH
        searching -> BrowseMethod.SEARCH
        ranking -> BrowseMethod.RANKING
        else -> BrowseMethod.FEED
    }
    val spec=(if(ranking) boards else feeds).find{it.optString("key")==feed}
    var rankingQuery by rememberSaveable{mutableStateOf<String?>(null)}
    BackHandler(rankingQuery!=null){rankingQuery=null}
    rankingQuery?.let{keyword->
        val domain=spec?.optString("category")?.ifBlank{null} ?: site.optString("category")
        AggregateSearch(store,prefs,catalog.filter{it.optBoolean("search") && !it.optBoolean("metadata")},keyword,initialDomain=domain,referenceSites=catalog)
        return
    }
    val options=(if(searching) site.optJSONArray("searchFilters") else spec?.optJSONArray("options")).objects()
    val common=(if(searching) site.optJSONObject("searchCommonFilters") else spec?.optJSONObject("commonFilters")) ?: JSONObject()
    val presetKey = if (postTarget == null && chart == null && searchLink == null && !ranking)
        JSONArray().put(source).put(if (searching) JSONObject.NULL else feed).toString() else null
    var localFilter by rememberSaveable(source,method,presetKey) {
        val saved = presetKey?.let(prefs::filterPreset)
        val selection = when {
            searching && useInitialFilters -> JSONObject().put("options",JSONObject(initialFilters))
            saved != null && !(searching && initialResults != null) ->
                JSONObject(saved.toString()).apply { put("options", remove("filters")) }
            else -> JSONObject()
        }
        mutableStateOf(selection.toString())
    }
    var optionsReady by rememberSaveable(source,method,presetKey) {
        mutableStateOf(presetKey==null || searching && (useInitialFilters || initialResults!=null) ||
            (JSONObject(localFilter).optJSONObject("options")?.length() ?: 0)==0)
    }
    LaunchedEffect(source,method,presetKey,query,optionsReady) {
        if (!optionsReady) {
            val next=JSONObject(localFilter)
            val restored=restoreFilterValues(options,next.optJSONObject("options") ?: JSONObject()) { key,parents ->
                readFilterChoices(context,siteReader,prefs,source,feed,query,searching,key,parents)
            }
            localFilter=next.put("options",restored).toString()
            optionsReady=true
        }
    }
    var submittedFilter by rememberSaveable(source,method) { mutableStateOf(false) }
    val filterText=if(chart!=null) chartOptions else localFilter
    val selection = remember(filterText) { JSONObject(filterText) }
    val canLoad = optionsReady && (!searchOnly || query.isNotBlank() || useInitialFilters || submittedFilter)
    val dateRange = remember(filterText) {
        val first = runCatching { albumDay(selection.optString("start")) }.getOrNull()
        val last = runCatching { albumDay(selection.optString("end")) }.getOrNull()
        if (first != null && last != null && first <= last) first..last else null
    }
    var filtering by rememberSaveable{mutableStateOf(false)}
    val filter=remember(prefs.filterJson){prefs.contentFilter()}
    DisposableEffect(filter){onDispose{filter.close()}}
    val keywordPages = remember(source, method, query, feed, filterText, keywords) {
        firstPage?.takeIf { query == it.terms.first() && filterText == "{}" }?.paging?.fork()
            ?: KeywordPages(keywords.takeIf { it.firstOrNull()==query } ?: listOf(query))
    }
    var allRows by remember(keywordPages){mutableStateOf(emptyList<JSONObject>())}
    var showBlocked by rememberSaveable { mutableStateOf(initialShowBlocked) }
    var hidePreviews by rememberSaveable { mutableStateOf(initialHidePreviews) }
    val feedPage = method == BrowseMethod.FEED
    var postType by rememberSaveable(postTarget) { mutableStateOf("all") }
    val scopedVisibility = searching || feedPage || postTarget != null
    val supportsPreviews = capabilities.optBoolean("previewContent")
    val revealBlocked = if (chart != null) chartShowBlocked else (scopedVisibility || ranking) && showBlocked
    val voiceFilter=site.optString("type")=="voice" && (searching || feedPage || searchLink!=null)
    var voiceForm by rememberSaveable(source,method) { mutableStateOf("all") }
    var voiceLanguage by rememberSaveable(source,method) { mutableStateOf("all") }
    fun voiceMatch(row:JSONObject):Boolean {
        fun label(key:String,values:Set<String>)=row.optString(key).takeIf { it in values } ?: "unknown"
        return !voiceFilter || (voiceForm=="all" || voiceForm==label("voiceMediaForm",setOf("audioOnly","videoOnly","mixed"))) &&
            (voiceLanguage=="all" || voiceLanguage==label("voiceLanguageStatus",setOf("chineseSpoken","chineseSubtitled","foreignOriginal")))
    }
    val unfilteredType = remember(voiceFilter,voiceForm,voiceLanguage,allRows, filter, scopedVisibility, ranking, revealBlocked, hidePreviews, dateRange) {
        allRows.filter { row ->
            voiceMatch(row) && (revealBlocked || ranking && row.optString("kind", "work") != "work" || filter.matchItem(source, row) == null) &&
                (!scopedVisibility || !hidePreviews || !row.onlyPreviews()) &&
                (dateRange == null || row.workDay()?.let { it in dateRange } == true)
        }
    }
    fun matchesPostType(row: JSONObject): Boolean {
        val attachments = row.optJSONArray("media").objects()
        return when (postType) {
            "image", "video" -> attachments.any { it.optString("type") == postType }
            "text" -> attachments.isEmpty() && row.optString("text").isNotBlank()
            "media" -> attachments.isNotEmpty()
            else -> true
        }
    }
    val view = remember(unfilteredType,postType) {
        if (postType == "all") unfilteredType else unfilteredType.filter(::matchesPostType)
    }
    var emptyPostPages by remember(keywordPages,postType,showBlocked,hidePreviews,voiceForm,voiceLanguage) { mutableIntStateOf(0) }
    var page by remember(keywordPages){mutableIntStateOf(1)}
    var cursor by remember(keywordPages){mutableStateOf<String?>(null)}
    var offset by remember(keywordPages){mutableIntStateOf(0)}
    var more by remember(keywordPages){mutableStateOf(false)}
    var busy by remember(keywordPages){mutableStateOf(true)}
    var problem by remember(keywordPages){mutableStateOf<String?>(null)}
    var retry by remember {mutableIntStateOf(0)}
    var delivered by remember(keywordPages){mutableStateOf<Pair<Int,Int>?>(null)}
    val list=androidx.compose.foundation.lazy.rememberLazyListState()
    LaunchedEffect(keywordPages){list.scrollToItem(0)}
    val visitedCursors = remember(keywordPages) { mutableSetOf<String>() }
    var jumpTarget by remember(keywordPages) { mutableStateOf<Int?>(null) }
    var totalPages by remember(keywordPages) { mutableStateOf<Int?>(null) }
    var choosingPage by remember { mutableStateOf(false) }
    val feedScope = rememberCoroutineScope()
    fun restartFeed(target: Int = 1) {
        if (busy) return
        page = 1
        cursor = null
        offset = 0
        emptyPostPages = 0
        keywordPages.reset()
        totalPages = null
        problem = null
        visitedCursors.clear()
        jumpTarget = target
        busy = true
        retry++
    }
    val article = site.optString("type") == "article"
    var articleMenu by remember(source,query,feed) { mutableStateOf<JSONObject?>(null) }
    var similarArticle by rememberSaveable(source) { mutableStateOf<String?>(null) }
    similarArticle?.let { target ->
        BackHandler { similarArticle=null }
        DetailDestination(store,prefs,source,site,catalog,JSONObject(target)) { similarArticle=null }
        return
    }
    val defaultList = site.optString("browseLayout") == "list" ||
        (site.optString("browseLayout") != "grid" && site.optString("type") == "novel")
    var listMode by rememberSaveable(source) { mutableStateOf(defaultList) }
    val short=!metadata && site.optString("category")=="shortvideo"
    var albumScope by rememberSaveable(source) { mutableStateOf<String?>(null) }
    albumScope?.let { snapshot ->
        UseReaderToolbar()
        MediaAlbum(store,prefs,source,if(searching) query else site.optString("name",source),snapshot) { albumScope=null }
        return
    }
    if (id != null && !short) {
        key(source, id) {
            var path by rememberSaveable { mutableStateOf(arrayListOf<String>()) }
            val history = androidx.compose.runtime.saveable.rememberSaveableStateHolder()
            // 网络正文和分页只随当前详情栈保存在内存，返回上级无需再次请求，也不会把远端内容写入系统状态。
            val detailStates = remember { mutableMapOf<String, OnlineDetailState>() }
            fun discard(work: String) {
                detailStates.remove(work)
                history.removeState(work)
            }
            val related = remember(path) { path.lastOrNull()?.let(::JSONObject) }
            val current = related?.getString("id") ?: id
            BackHandler(path.isNotEmpty()) {
                discard(current)
                path = ArrayList(path.dropLast(1))
            }
            history.SaveableStateProvider(current) {
                var sourcePage by rememberSaveable { mutableStateOf(false) }
                var sourceEntry by rememberSaveable { mutableStateOf<String?>(null) }
                if(sourcePage) {
                    BackHandler { if(sourceEntry!=null)sourceEntry=null else sourcePage=false }
                    val entry=remember(sourceEntry){sourceEntry?.let(::JSONObject)}
                    SiteBrowser(store,prefs,source,entry?.optString("id"),entry,catalog=catalog){sourceEntry=it.toString()}
                    return@SaveableStateProvider
                }
                TranslationPage(current) {
                    OnlineDetail(store, source, current, related ?: preview, metadata && related == null,
                        site, images, prefs, catalog, initialEpisode.takeIf { related == null }, metadataContext,
                        detailStates.getOrPut(current) { OnlineDetailState() },
                        { detailStates.remove(current); sourcePage=true }) { row ->
                        val next = row.getString("id")
                        if (next != current) {
                            val index = path.indexOfFirst { JSONObject(it).getString("id") == next }
                            if (next == id || index >= 0) {
                                val keep = if (next == id) 0 else index + 1
                                path.drop(keep).forEach { discard(JSONObject(it).getString("id")) }
                                path = ArrayList(path.take(keep))
                            } else {
                                path = ArrayList(path + row.toString())
                            }
                        }
                    }
                }
            }
        }
        return
    }
    LaunchedEffect(keywordPages,page,retry,canLoad) {
        if(delivered==page to retry)return@LaunchedEffect
        busy=true;problem=null
        try {
            if(!canLoad){more=false;return@LaunchedEffect}
            if (feed.isEmpty() && !searching && searchLink==null && postTarget==null) {more=false;return@LaunchedEffect}
            val chosen=selection.optJSONObject("options") ?: JSONObject()
            val options=JSONObject().put("page",page).put("cursor",cursor).put("options",chosen).put("common",selection.optJSONObject("common") ?: JSONObject())
            val args=when(method) {
                BrowseMethod.SUBSCRIPTION_POSTS -> JSONArray().put(postTarget).put(JSONObject().put("cursor",cursor ?: JSONObject.NULL))
                BrowseMethod.SEARCH_LINK -> JSONArray().put(searchLink).put(options)
                BrowseMethod.SEARCH -> JSONArray().put(options.put("keyword",query).put("filters",chosen))
                BrowseMethod.METADATA_SEARCH -> JSONArray().put(query).put(JSONObject().put("category",site.optString("category")))
                BrowseMethod.RANKING -> JSONArray().put(feed).put(options.put("offset",offset))
                else -> JSONArray().put(feed).put(options)
            }
            val initial = firstPage?.takeIf { page == 1 && query == it.terms.first() && filterText == "{}" }
            firstPage = null
            val result=if (initial != null) initial.document else if (method==BrowseMethod.SEARCH && (initialResults!=null || keywords.size>1)) {
                keywordPages.next { word, number, token ->
                    val opts=JSONObject(options.toString()).put("keyword",word).put("page",number).put("cursor",token)
                    JSONObject(siteReader.read(context,prefs.proxy){s,r->s.browse(source,method,JSONArray().put(opts).toString(),r)})
                }
            } else {
                val raw=siteReader.read(context,prefs.proxy){s,r->s.browse(source,method,args.toString(),r)}
                if (method==BrowseMethod.METADATA_SEARCH) JSONObject().put("items",JSONArray(raw)) else JSONObject(raw)
            }
            val fetched=(result.optJSONArray("items").objects() + result.optJSONArray("sections").objects().flatMap { it.optJSONArray("items").objects() })

            val fresh = if (postTarget == null) fetched else fetched.map { post ->
                JSONObject(post.toString()).apply {
                    put("presentation","post");put("downloadScope",JSONObject().put("target",postTarget))
                    if (optString("title").isBlank()) put("title",optString("text").lineSequence().firstOrNull()?.take(120).orEmpty().ifBlank { getString("id") })
                }
            }
            offset+=result.optJSONArray("items")?.length() ?: 0
            val next=if(result.isNull("cursor")) null else result.optString("cursor")
            val hasNext = result.optBoolean("hasNext")
            val validCursor = if (next == null) postTarget == null
                else (postTarget == null || next.isNotEmpty()) && visitedCursors.add(next)
            more = hasNext && validCursor
            if ((postTarget != null || linkHeader != null) && hasNext && !validCursor) problem = prefs.tr("分页链接无效")
            cursor=next
            totalPages = result.optInt("totalPages").takeIf { it > 0 } ?: totalPages
            val jumping = jumpTarget
            val previousPostIds = if ((postTarget != null || voiceFilter) && page > 1) allRows.mapTo(mutableSetOf()) { it.optString("id") } else emptySet()
            allRows=((if(page==1 || jumping != null) emptyList() else allRows)+fresh).distinctBy { it.optString("id").ifBlank {it.optString("workId").ifBlank {it.toString()}} }
            if (postTarget != null || voiceFilter) {
                val visibleNew = fresh.any { row ->
                    row.optString("id") !in previousPostIds && matchesPostType(row) && voiceMatch(row) &&
                        (showBlocked || filter.matchItem(source,row) == null) && (!hidePreviews || !row.onlyPreviews())
                }
                emptyPostPages = if (visibleNew) 0 else emptyPostPages+1
            }
            delivered=page to retry
            if (jumping != null) {
                if (page < jumping && more) {
                    page++
                } else {
                    jumpTarget = null
                    list.scrollToItem(0)
                }
            }
        } catch(e:CancellationException){throw e}
        catch(e:Exception){
            RuntimeJournal.sourceFailure(if (searching) RuntimeJournal.Event.SourceSearch else RuntimeJournal.Event.SourceFeed,e)
            problem=sourceMessage(e)
        }
        finally {busy=false}
    }
    suspend fun moviePage(number:Int,token:String?,post:Boolean):JSONObject {
        if(!post && prefs.dataSavingMode=="super") return JSONObject().put("items",JSONArray())
        val chosen=selection.optJSONObject("options") ?: JSONObject()
        val params=JSONObject().put("page",number).put("cursor",token).put("options",chosen)
            .put("common",selection.optJSONObject("common") ?: JSONObject())
        val route=when { !post->BrowseMethod.FEED;postTarget!=null->BrowseMethod.SUBSCRIPTION_POSTS;searching->BrowseMethod.SEARCH;else->BrowseMethod.FEED }
        val args=when(route) {
            BrowseMethod.SUBSCRIPTION_POSTS -> JSONArray().put(postTarget).put(JSONObject().put("cursor",token ?: JSONObject.NULL))
            BrowseMethod.SEARCH -> JSONArray().put(params.put("filters",chosen).put("keyword",query))
            else -> JSONArray().put(feed).put(params)
        }
        return JSONObject(siteReader.read(context,prefs.proxy){service,r->service.browse(source,route,args.toString(),r)})
    }
    if (short && id!=null) {
        key(id) {
            var seed by remember {mutableStateOf(preview ?: allRows.find{it.optString("id")==id})}
            var problemSeed by remember {mutableStateOf<String?>(null)}
            var fetchSeed by remember {mutableIntStateOf(0)}
            LaunchedEffect(id,fetchSeed) {
                if(seed==null) try {
                    problemSeed=null
                    seed=withContext(Dispatchers.IO){store.storedWork(source,id)?.let(::JSONObject)}
                    if(seed==null) seed=JSONObject(siteReader.read(context,prefs.proxy){service,r->
                        service.browse(source,BrowseMethod.DETAIL,JSONArray().put(id).toString(),r)
                    })
                } catch(e:CancellationException){throw e}
                catch(e:Exception){problemSeed=sourceMessage(e)}
            }
            val dispatcher=androidx.activity.compose.LocalOnBackPressedDispatcherOwner.current?.onBackPressedDispatcher
            val selected=seed
            if(selected!=null) PostVideoSequence(store,prefs,source,allRows,delivered?.first ?: 0,cursor,
                delivered==null || more,false,selected,false,{filter.matchItem(source,it)},{n,t->moviePage(n,t,false)}) {dispatcher?.onBackPressed()}
            else if(problemSeed!=null) Failure(problemSeed!!,prefs::tr){fetchSeed++} else CircularProgressIndicator()
        }
        return
    }
    if (chart == null && linkHeader == null) {
        Text(
            text = site.optString("name", source),
            modifier = Modifier.padding(horizontal = ParkGap.page, vertical = 2.dp),
            style = MaterialTheme.typography.titleLarge,
            fontFamily = FontFamily.Serif,
            fontWeight = FontWeight.SemiBold,
            maxLines = 1,
            overflow = TextOverflow.Ellipsis,
        )
    }
    if (postTarget == null && searchLink == null && chart == null && site.optJSONObject("account") != null) {
        SiteAccountStrip(source, site, prefs) { retry++ }
    }
    if(postTarget==null && searchLink==null && chart==null && (capabilities.optBoolean("search") || capabilities.optBoolean("metadataSearch"))) {
        fun submit(words: List<String>) {
            val word = words.first()
            if (searching && word != query) {
                val next = JSONObject(localFilter)
                val values = next.optJSONObject("options")
                val roots = options.filter { it.optBoolean("dynamic") && it.optBoolean("keywordDependent") }
                    .map { it.getString("key") }.toSet()
                dependentFilters(options, roots).forEach { values?.remove(it) }
                localFilter = next.toString()
            } else if (word == query && words == keywords.ifEmpty { listOf(query) }) restartFeed()
            submittedFilter=true
            keywords = ArrayList(words)
            useInitialFilters=false
            query=word
        }
        val suggestions = if (capabilities.optBoolean("searchSuggestions")) listOf(SuggestionSite(source,site.optString("name",source))) else emptyList()
        val requester=remember { androidx.compose.ui.focus.FocusRequester() }
        LaunchedEffect(Unit){if(needsFocus){requester.requestFocus();needsFocus=false}}
        SearchField(input, { input = it }, suggestions, prefs, false,focusOnEntry=requester) { keyword, _ ->
            input = androidx.compose.ui.text.input.TextFieldValue(keyword, androidx.compose.ui.text.TextRange(keyword.length))
            submit(listOf(keyword))
        }
        if (!metadata && capabilities.optBoolean("search")) {
            Box(Modifier.padding(horizontal = ParkGap.page)) {
                KeywordTranslationButton(input.text.trim(), prefs) { submit(it) }
            }
        }
    }
    if(postTarget==null && searchLink==null && chart==null) {
        Row(
            modifier = Modifier
                .fillMaxWidth()
                .horizontalScroll(rememberScrollState())
                .padding(horizontal = ParkGap.page, vertical = 2.dp),
            horizontalArrangement = Arrangement.spacedBy(ParkGap.s),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            if (presetKey != null || options.isNotEmpty() || common.length() > 0) {
                ParkCapsuleChip(
                    label = prefs.tr("筛选"),
                    selected = filtering,
                    onClick = { if (optionsReady) filtering = true },
                    leadingIcon = R.drawable.tune,
                    isTab = false,
                )
            }
            if (hasSubscriptionEntry && subscription?.optBoolean("joinedTargets") == true) {
                val creators = subscription.optBoolean("joinedCreators")
                val channels = subscription.optBoolean("communities")
                if (creators || !channels) {
                    ParkCapsuleChip(
                        label = prefs.tr(if (creators) "已关注博主" else "已加入或已关注"),
                        selected = false,
                        onClick = { joined = false },
                        isTab = false,
                    )
                }
                if (channels) {
                    ParkCapsuleChip(
                        label = prefs.tr("已加入频道"),
                        selected = false,
                        onClick = { joined = true },
                        isTab = false,
                    )
                }
            }
            if (!searchOnly) (feeds.map { false to it } + boards.map { true to it }).forEach { (rank, f) ->
                val key = f.getString("key")
                val selectedChip = !searching && ranking == rank && key == feed
                ParkCapsuleChip(
                    label = copy.text(f.optString("label", key), emptyMap()),
                    selected = selectedChip,
                    onClick = {
                        useInitialFilters = false
                        board = rank
                        feed = key
                        query = ""
                        input = androidx.compose.ui.text.input.TextFieldValue("")
                    },
                )
            }
        }
    }
    if(filtering) DiscoveryFilters(source,feed,query,options,common,filterText,copy,prefs,{filtering=false},presetKey,searching) {
        submittedFilter=true;localFilter=it;filtering=false
    }
    val postScope = !ranking && !metadata && searchLink==null && site.optString("category")=="other" &&
        (if(searching) keywords.size<=1 && (query.isNotBlank() || useInitialFilters || submittedFilter) else postTarget!=null || feed.isNotBlank())
    var postMode by rememberSaveable(source,method,query,feed) { mutableStateOf(false) }
    if(postScope) {
        Row(
            modifier = Modifier.padding(horizontal = ParkGap.page, vertical = 2.dp),
            horizontalArrangement = Arrangement.spacedBy(ParkGap.s),
        ) {
            if (capabilities.optBoolean("album")) {
                ParkCapsuleChip(
                    label = prefs.tr("相册"),
                    selected = false,
                    isTab = false,
                    onClick = {
                        val selected=JSONObject(filterText)
                        val values=selected.optJSONObject("options") ?: JSONObject()
                        val shared=selected.optJSONObject("common") ?: JSONObject()
                        albumScope=(if(postTarget!=null) JSONObject().put("target",postTarget) else if(searching) JSONObject().put("search",JSONObject().put("keyword",query).put("filters",values).put("common",shared))
                            else JSONObject().put("feed",feed).put("options",values).put("common",shared)).toString()
                    },
                )
            }
            if (site.optBoolean("postShortVideos")) {
                ParkCapsuleChip(
                    label = prefs.tr("短视频模式"),
                    selected = false,
                    isTab = false,
                    onClick = { postMode = true },
                )
            }
        }
        if (postMode) PostVideoSequence(store,prefs,source,allRows,delivered?.first ?: 0,cursor,delivered==null || more,
            true,null,postTarget!=null,{filter.matchItem(source,it)},{n,t->moviePage(n,t,true)}) {postMode=false}
    }
    if (postTarget != null) {
        Row(
            modifier = Modifier
                .fillMaxWidth()
                .horizontalScroll(rememberScrollState())
                .padding(horizontal = ParkGap.page, vertical = 2.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(ParkGap.s),
        ) {
            SearchVisibilityOptions(prefs, showBlocked, hidePreviews, { showBlocked = it }, if (supportsPreviews) { value -> hidePreviews = value } else null)
            for ((type, label) in listOf("all" to "全部", "image" to "图片", "video" to "视频", "text" to "纯文本", "media" to "仅有媒体")) {
                ParkCapsuleChip(label = prefs.tr(label), selected = postType == type, onClick = { postType = type })
            }
        }
    }
    if(voiceFilter) {
        Row(
            modifier = Modifier
                .fillMaxWidth()
                .horizontalScroll(rememberScrollState())
                .padding(horizontal = ParkGap.page),
            horizontalArrangement = Arrangement.spacedBy(ParkGap.s),
        ) {
            SettingChoice(prefs.tr("类型"),voiceForm,mapOf("all" to "全部","audioOnly" to "纯音频","videoOnly" to "带视频","mixed" to "音画混合","unknown" to "未标注").mapValues { prefs.tr(it.value) },true){voiceForm=it}
            SettingChoice(prefs.tr("语言"),voiceLanguage,mapOf("all" to "全部","chineseSpoken" to "中文配音","chineseSubtitled" to "中文字幕","foreignOriginal" to "外语原版","unknown" to "未标注").mapValues { prefs.tr(it.value) },true){voiceLanguage=it}
        }
    }
    if (searching) {
        Box(Modifier.padding(horizontal = ParkGap.page, vertical = 2.dp)) {
            SearchVisibilityOptions(prefs, showBlocked, hidePreviews, { showBlocked = it }, { hidePreviews = it })
        }
    }
    if (ranking && chart == null) {
        Box(Modifier.padding(horizontal = ParkGap.page, vertical = 2.dp)) {
            SearchVisibilityOptions(prefs, showBlocked, false, { showBlocked = it })
        }
    }
    if (id == null && (feedPage || method == BrowseMethod.SEARCH_LINK && linkHeader == null || postTarget != null)) {
        DetailBarActions {
            IconButton(enabled = !busy, onClick = { restartFeed() }) {
                Icon(painterResource(R.drawable.refresh_action), prefs.tr("刷新"))
            }
            if (feedPage) {
                if (!article) {
                    IconButton(onClick = { listMode = !listMode }) {
                        Icon(
                            painterResource(if (listMode) R.drawable.grid_action else R.drawable.list_action),
                            prefs.tr(if (listMode) "切换为卡片" else "切换为单行列表"),
                        )
                    }
                }
                var open by remember { mutableStateOf(false) }
                Box {
                    IconButton(onClick = { open = true }) {
                        Icon(painterResource(R.drawable.more_action), prefs.tr("更多"))
                    }
                    DropdownMenu(open, { open = false }) {
                        DropdownMenuItem(
                            text = { Text(prefs.tr(if (showBlocked) "隐藏已屏蔽内容" else "显示已屏蔽内容")) },
                            onClick = { showBlocked = !showBlocked; open = false },
                        )
                        if (supportsPreviews) {
                            DropdownMenuItem(
                                text = { Text(prefs.tr(if (hidePreviews) "显示仅供预览的作品" else "隐藏仅供预览的作品")) },
                                onClick = { hidePreviews = !hidePreviews; open = false },
                            )
                        }
                        DropdownMenuItem(
                            text = { Text(prefs.tr("跳转指定页")) },
                            enabled = !busy,
                            onClick = { choosingPage = true; open = false },
                        )
                        DropdownMenuItem(
                            text = { Text(prefs.tr("回到顶部")) },
                            onClick = { open = false; feedScope.launch { list.animateScrollToItem(0) } },
                        )
                    }
                }
            }
        }
    }
    if (choosingPage) {
        var value by remember { mutableStateOf(page.toString()) }
        val number = value.toIntOrNull()?.takeIf { it > 0 && it <= (totalPages ?: Int.MAX_VALUE) }
        AlertDialog(onDismissRequest = { choosingPage = false }, title = { Text(prefs.tr("跳转指定页")) },
            text = { OutlinedTextField(value, { value = it }, label = { Text(prefs.tr("页码")) }, singleLine = true,
                keyboardOptions = androidx.compose.foundation.text.KeyboardOptions(keyboardType = androidx.compose.ui.text.input.KeyboardType.Number)) },
            confirmButton = { TextButton(enabled = number != null, onClick = { number?.let(::restartFeed); choosingPage = false }) { Text(prefs.tr("跳转")) } },
            dismissButton = { TextButton(onClick = { choosingPage = false }) { Text(prefs.tr("取消")) } })
    }
    articleMenu?.let { selected ->
        val workId=selected.getString("id")
        WorkActions(store,prefs,source,workId,selected.getString("title"),catalog.associateBy { it.getString("key") },
            changed={articleMenu=null},dismiss={articleMenu=null},details={articleMenu=null; select(selected)},
            openExisting={siteId,id->articleMenu=null; similarArticle=JSONObject().put("type","work").put("source",siteId).put("id",id).toString()},
            preview=selected,canInteract=capabilities.optBoolean("interaction"))
    }
    val grid = linkHeader != null || feedPage && !article && !listMode
    val authorGrid = linkHeader != null
    val configuration = LocalConfiguration.current
    val kind = site.optString("type")
    val category = site.optString("category")
    val live = category == "live"
    val gridAspect = if (authorGrid) 16f / 9f else shelfGridAspect(view, kind, category)
    val columns = if (grid) adaptiveGridColumns(
        screenWidthDp = configuration.screenWidthDp,
        fontScale = configuration.fontScale,
        fixedColumns = if (authorGrid) 0 else prefs.gridColumns,
        landscape = gridAspect > 1f,
    ) else 1
    PullToRefreshBox(
        isRefreshing = busy && jumpTarget == 1,
        onRefresh = {
            if (canLoad) restartFeed()
        },
        modifier = Modifier.fillMaxWidth()
    ) {
        LazyColumn(
            state = list,
            modifier = Modifier.fillMaxSize(),
            contentPadding = PaddingValues(top = 4.dp, bottom = 16.dp),
        ) {
            if (linkHeader != null) item(key = "link-header") { linkHeader() }
            if (grid) {
                items(view.chunked(columns)) { group ->
                    Row(
                        modifier = Modifier
                            .fillMaxWidth()
                            .padding(horizontal = ParkGap.page),
                        horizontalArrangement = Arrangement.spacedBy(if (authorGrid) 12.dp else 8.dp),
                    ) {
                        for (row in group) {
                            val workId = row.optString("id")
                            val title = row.optString("title").ifBlank { row.optString("name") }
                            val aspect = if (authorGrid) 16f / 9f else itemCoverAspect(row, kind, category)
                            val duration = if (authorGrid || live) "" else row.optString("duration").ifBlank { row.optString("length") }
                            val badge = if (authorGrid || live) "" else row.optString("badge")
                            Column(
                                modifier = Modifier
                                    .weight(1f)
                                    .clickable(
                                        enabled = workId.isNotBlank() &&
                                            (metadata || short || capabilities.optBoolean("detail")),
                                    ) { select(row) }
                                    .padding(top = 4.dp, bottom = if (authorGrid) 16.dp else 8.dp),
                            ) {
                                val url = row.optString("cover")
                                WorkCoverBox(
                                    images = images,
                                    url = url,
                                    title = title,
                                    kind = if (authorGrid) "video" else kind,
                                    prefs = prefs,
                                    aspect = aspect,
                                    sourceBlurred = row.optBoolean("coverBlurred"),
                                    live = !authorGrid && live,
                                    duration = duration,
                                    badge = badge,
                                    overlayTitle = false,
                                )
                                if (authorGrid) {
                                    Spacer(Modifier.height(6.dp))
                                    RemoteText(
                                        title,
                                        linkTranslation,
                                        prefs,
                                        MaterialTheme.typography.bodyLarge.copy(fontFamily = FontFamily.Serif),
                                        maxLines = 2,
                                    )
                                } else if (!live) {
                                    Spacer(Modifier.height(5.dp))
                                    val titleStyle = if (columns >= 3) {
                                        MaterialTheme.typography.bodySmall
                                    } else {
                                        MaterialTheme.typography.bodyMedium
                                    }
                                    Text(
                                        text = title,
                                        style = titleStyle.copy(fontFamily = FontFamily.Serif),
                                        fontWeight = FontWeight.Medium,
                                        maxLines = 2,
                                        overflow = TextOverflow.Ellipsis,
                                    )
                                    val meta = workMetadataSummary(row, prefs)
                                    if (meta.isNotEmpty()) {
                                        Text(
                                            text = meta,
                                            style = MaterialTheme.typography.labelSmall,
                                            color = MaterialTheme.colorScheme.onSurfaceVariant,
                                            maxLines = 1,
                                            overflow = TextOverflow.Ellipsis,
                                        )
                                    }
                                }
                            }
                        }
                        repeat(columns - group.size) { Spacer(Modifier.weight(1f)) }
                    }
                }
            } else items(view){item->
                val key=if(ranking) item.optString("workId").ifBlank {item.optString("id")} else item.optString("id")
                val boardKind=spec?.optString("kind","work")
                val keyword=item.optString("keyword").ifBlank{item.optString("title")}
                val searchRank=ranking && (boardKind!="work" || spec.optString("feed").isBlank())
                val allowed=(!ranking || boardKind!="seller") && (if(searchRank)keyword.isNotBlank() else key.isNotEmpty() && (postTarget!=null || metadata || short || capabilities.optBoolean("detail")))
                val open={if(searchRank){if(openChartSearch!=null)openChartSearch(keyword) else rankingQuery=keyword} else select(JSONObject(item.toString()).put("id",key))}
                if(site.optString("type")=="article" && !ranking) {
                    Column(
                        modifier = Modifier.fillMaxWidth().combinedClickable(
                            enabled = allowed,
                            onClick = open,
                            onLongClick = {
                                articleMenu = JSONObject(item.toString()).put("mediaKind", "article").put("contentDomain", site.getString("category"))
                            },
                        ).padding(horizontal = ParkGap.page, vertical = 12.dp),
                        verticalArrangement = Arrangement.spacedBy(8.dp),
                    ) {
                        Text(item.optString("title"), style = MaterialTheme.typography.titleMedium, fontFamily = FontFamily.Serif)
                        item.optString("uploaded").takeIf { it.isNotBlank() }?.let {
                            Text(it, style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
                        }
                        item.optString("cover").takeIf { it.startsWith("https://") }?.let { url ->
                            val aspect = item.optDouble("coverAspect", 16.0 / 9.0).takeIf { it.isFinite() } ?: 16.0 / 9.0
                            val shape = RoundedCornerShape(ParkRadii.small)
                            OnlinePicture(
                                images, url, item.optString("title"), prefs, cover = true,
                                sourceBlurred = item.optBoolean("coverBlurred"),
                                modifier = Modifier
                                    .fillMaxWidth()
                                    .aspectRatio(aspect.coerceIn(1.0, 2.0).toFloat())
                                    .clip(shape)
                                    .border(coverBorderStroke(MaterialTheme.colorScheme), shape),
                            )
                        }
                    }
                    HorizontalDivider(
                        modifier = Modifier.padding(horizontal = ParkGap.page),
                        color = MaterialTheme.colorScheme.outlineVariant.copy(alpha = 0.5f),
                    )
                } else if(ranking) key(key,item.optString("rank"),item.optString("title")) {
                    RankingResultRow(item,site,prefs,images,allowed,searchRank,open,
                        chartDetails?.takeIf {boardKind=="work"}?.let{details->{details(item)}})
                } else ListItem(headlineContent={Text(item.optString("title").ifBlank{item.optString("name")},fontFamily=FontFamily.Serif)},
                    supportingContent=if(ranking) {{ Column {
                        item.optString("rank").takeIf{it.isNotBlank()}?.let{Text(prefs.tr("第 {rank} 名",mapOf("rank" to it)))}
                        item.optString("subtitle").takeIf{it.isNotBlank()}?.let{Text(it)}
                    } }} else null,
                    trailingContent=if(chartDetails!=null && boardKind=="work") {{TextButton(onClick={chartDetails(item)}){Text(prefs.tr("详情"))}}} else null,
                    leadingContent=item.optString("cover").takeIf { it.startsWith("https://") }?.let { url ->
                        {
                            val aspect = itemCoverAspect(item, kind, category)
                            val thumbModifier = (if (aspect > 1f) Modifier.size(96.dp, 54.dp) else Modifier.size(56.dp, 80.dp))
                                .clip(RoundedCornerShape(8.dp))
                                .border(coverBorderStroke(MaterialTheme.colorScheme), RoundedCornerShape(8.dp))
                            OnlinePicture(images, url, item.optString("title"), prefs, cover = true, sourceBlurred = item.optBoolean("coverBlurred"), modifier = thumbModifier)
                        }
                    },
                    modifier=Modifier.clickable(enabled=allowed,onClick=open))
            }
            item {
                when {
                    problem!=null->SourceReadFailure(source,problem!!,prefs){if (postTarget != null && !more) restartFeed() else retry++}
                    busy->CircularProgressIndicator(Modifier.padding(16.dp))
                    more->{
                        if (linkHeader != null) LaunchedEffect(page, retry) {
                            snapshotFlow { list.layoutInfo.visibleItemsInfo.lastOrNull()?.index == list.layoutInfo.totalItemsCount - 1 }
                                .first { it }
                            if (!busy) { busy = true; page++ }
                        }
                        if((postTarget!=null && !postMode || voiceFilter && (voiceForm!="all" || voiceLanguage!="all")) && emptyPostPages<3) LaunchedEffect(page,retry,postType,showBlocked,hidePreviews,voiceForm,voiceLanguage) {
                            if (!busy) { busy=true;page++ }
                        }
                        TextButton(onClick={if(!busy){emptyPostPages=0;busy=true;page++}}){Text(prefs.tr("加载更多"))}
                    }
                    view.isEmpty()->Text(prefs.tr(when {
                        searchOnly && !capabilities.optBoolean("search")->"此站点不支持搜索"
                        searchOnly && query.isBlank() && !useInitialFilters->"站点页不自动加载作品，输入关键词后搜索"
                        else->"暂无内容"
                    }),Modifier.padding(16.dp))
                    linkHeader != null -> {
                        val hidden = (allRows.size - view.size).coerceAtLeast(0)
                        val suffix = if (hidden > 0) prefs.tr("（已隐藏 {value0} 部）", mapOf("value0" to hidden.toString())) else ""
                        Box(Modifier.fillMaxWidth().padding(20.dp), contentAlignment = Alignment.Center) {
                            Text(prefs.tr("· 已经到底了 · 共 {value0} 部{value1} ·", mapOf(
                                "value0" to view.size.toString(), "value1" to suffix)),
                                color = MaterialTheme.colorScheme.onSurfaceVariant, style = MaterialTheme.typography.labelMedium)
                        }
                    }
                }
            }
        }
    }
}
