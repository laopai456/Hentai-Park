import {api,mediaUrl} from './api.js';
let controller:AbortController|undefined,done='',pending='';
/** Warms the next chapter's media tail (grant → HLS playlist → first segment) while the current one plays. Once per target chapter; failures are silent and the regular switch path retries normally. Progressive (non-HLS) content only warms the chapter payload. */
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
   if(choice.format!=='hls')return;
   const grant=await api.mediaToken(choice.mediaAuthorization,abort.signal);
   if(abort.signal.aborted)return;
   const entry=new URL(mediaUrl(grant.token),window.location.origin);
   let playlist=await (await fetch(entry,{credentials:'include',signal:abort.signal})).text();
   // master playlist → 先取首个变体列表再定位首片
   for(let depth=0;/#EXT-X-STREAM-INF/.test(playlist)&&depth<2;depth++){
    const variant=playlist.split('\n').find(line=>line.trim()&&!line.startsWith('#'));
    if(!variant)break;
    const variantUrl=new URL(variant.trim(),entry);
    playlist=await (await fetch(variantUrl,{credentials:'include',signal:abort.signal})).text();
    entry.href=String(variantUrl);
   }
   if(abort.signal.aborted)return;
   const segment=playlist.split('\n').map(line=>line.trim()).find(line=>line&&!line.startsWith('#'));
   if(!segment)return;
   await fetch(new URL(segment,entry),{credentials:'include',signal:abort.signal});
  }catch{/* 预取让路：任何失败都不打扰当前播放，切集时走正常加载与既有重试 */}
 })();
}
