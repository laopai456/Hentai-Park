import {api,mediaUrl} from './api.js';
let controller:AbortController|undefined,done='',pending='';
/** Warms the next chapter's media tail while the current one plays: grant → HLS playlists → ~16s of leading
 * segments (bodies fully read so the instance-side segment cache fills; switch-episode then serves from cache).
 * Progressive (non-HLS) content warms the grant only — browser Range strings never match a prefetched range.
 * Once per target chapter; failures are silent and the regular switch path retries normally. */
export function prefetchNextEpisode(source:string,workId:string,nextChapterId:string,healthy:boolean):void{
 const key=JSON.stringify([source,workId,nextChapterId]);
 if(!healthy||key===done||key===pending)return;
 if(pending&&pending!==key){controller?.abort();controller=undefined;}
 pending=key;
 const abort=controller=new AbortController();
 void (async()=>{
  try{
   const reader=await api.reader(source,workId,nextChapterId,abort.signal,false);
   const choice=(reader.mediaChoices??[]).find(item=>item.preferred)??reader.mediaChoices?.[0];
   if(!choice||abort.signal.aborted)return;
   const grant=await api.mediaToken(choice.mediaAuthorization,abort.signal);
   if(abort.signal.aborted)return;
   if(choice.format!=='hls')return;
   const entry=new URL(mediaUrl(grant.token),window.location.origin);
   let playlist=await (await fetch(entry,{credentials:'include',signal:abort.signal})).text();
   // master playlist → 先取首个变体列表再定位分片
   for(let depth=0;/#EXT-X-STREAM-INF/.test(playlist)&&depth<2;depth++){
    const variant=playlist.split('\n').find(line=>line.trim()&&!line.startsWith('#'));
    if(!variant)break;
    const variantUrl=new URL(variant.trim(),entry);
    playlist=await (await fetch(variantUrl,{credentials:'include',signal:abort.signal})).text();
    entry.href=String(variantUrl);
   }
   if(abort.signal.aborted)return;
   // 顺序收集开头约 16 秒（至多 8 个）分片；EXTINF 缺失时按 4 秒估
   const targets:string[]=[];
   let covered=0,duration=4;
   for(const line of playlist.split('\n').map(line=>line.trim()).filter(Boolean)){
    if(line.startsWith('#EXTINF:')){duration=Number.parseFloat(line.slice(8).split(',')[0]??'')||4;continue;}
    if(line.startsWith('#'))continue;
    targets.push(new URL(line,entry).toString());
    covered+=duration;
    duration=4;
    if(covered>=16||targets.length>=8)break;
   }
   let bytes=0;
   for(const target of targets){
    if(abort.signal.aborted)return;
    // 必须完整读完：实例对客户端断连会立刻取消上游请求，半途断开就填不进旁路缓存
    const response=await fetch(target,{credentials:'include',signal:abort.signal});
    bytes+=(await response.arrayBuffer()).byteLength;
    if(bytes>24*1024*1024)break;
   }
  }catch{/* 预取让路：任何失败都不打扰当前播放，切集时走正常加载与既有重试 */}
 })();
}
