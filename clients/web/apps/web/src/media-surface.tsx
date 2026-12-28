import {useContext,useEffect,useRef,useState,type ReactNode} from 'react';
import {t} from './i18n.js';
import {attachMediaSession} from './media-session.js';
import {PreferenceSettingsContext} from './preferences.js';
import './media-surface.css';

const time=(value:number)=>Number.isFinite(value)?Math.floor(value/60)+':'+String(Math.floor(value%60)).padStart(2,'0'):'0:00';
const coarse=typeof matchMedia==='function'&&matchMedia('(pointer:coarse)').matches;
const seekStep=10;
/* Pseudo-fullscreen survives remounts (chapter switches) until the user leaves it explicitly. */
let carryFull=false;
const expandPath=<path d="M4 9V5a1 1 0 0 1 1-1h4M15 4h4a1 1 0 0 1 1 1v4M20 15v4a1 1 0 0 1-1 1h-4M9 20H5a1 1 0 0 1-1-1v-4"/>,collapsePath=<path d="M9 4v4a1 1 0 0 1-1 1H4M20 9h-4a1 1 0 0 1-1-1V4M15 20v-4a1 1 0 0 1 1-1h4M4 15h4a1 1 0 0 1 1 1v4"/>;
const rewindPath=<path d="M5 8a8 8 0 1 1-1 7M5 3v5h5"/>,forwardPath=<path d="M19 8a8 8 0 1 0 1 7M19 3v5h-5"/>;
/* 每部作品的画面比例记忆：元数据到达前先按记忆（无记忆则用载荷 ratio 提示）摆框，播放前不再固定横 16:9。hls.js 清单解析出的比例经 hp:media-ratio 事件提前递入。 */
const RATIO_STORE='hp:media-ratio';
const readStoredRatio=(key:string)=>{try{const value=(JSON.parse(localStorage.getItem(RATIO_STORE)??'{}') as Record<string,unknown>)[key];return typeof value==='number'&&Number.isFinite(value)&&value>0?value:undefined;}catch{return undefined;}};
const writeStoredRatio=(key:string,ratio:number)=>{try{const map=JSON.parse(localStorage.getItem(RATIO_STORE)??'{}') as Record<string,number>;if(!(key in map)){const keys=Object.keys(map);for(const stale of keys.slice(0,Math.max(0,keys.length-199)))delete map[stale];}map[key]=ratio;localStorage.setItem(RATIO_STORE,JSON.stringify(map));}catch{/* 写不进（隐私模式等）就放弃记忆 */}};
/** Owns only presentation and input. The caller retains loading, authorization and progress. */
export function MediaSurface({children,settings,actions,audio=false,title,artwork,artworkUrl,subtitle,episode,ratioKey,hintRatio}:{children:ReactNode;settings?:ReactNode;actions?:ReactNode;audio?:boolean;title?:string;artwork?:ReactNode;artworkUrl?:string;subtitle?:string;episode?:string;ratioKey?:string;hintRatio?:number}) {
 const root=useRef<HTMLDivElement>(null),menuButton=useRef<HTMLButtonElement>(null);
 /* 按钮常驻（videoBarPersistent）只作用于视频：音声表面本就恒显控件。 */
 const persistent=!audio&&useContext(PreferenceSettingsContext).videoBarPersistent===true;
 const [media,setMedia]=useState<HTMLMediaElement|null>(null),[playing,setPlaying]=useState(false),[position,setPosition]=useState(0),[duration,setDuration]=useState(0),[volume,setVolume]=useState(1),[open,setOpen]=useState(false),[error,setError]=useState(''),[ratio,setRatio]=useState<number|undefined>(()=>ratioKey?(readStoredRatio(ratioKey)??hintRatio):undefined),[boost,setBoost]=useState(false);
 const [awake,setAwake]=useState(true),[focused,setFocused]=useState(false),[native,setNative]=useState(false),[target,setTarget]=useState<number|null>(null);
 const [full,setFull]=useState(carryFull),[realFull,setRealFull]=useState(false),[flash,setFlash]=useState<''|'back'|'forward'>(''),[buffered,setBuffered]=useState(0),[portraitViewport,setPortraitViewport]=useState(()=>typeof matchMedia==='function'&&matchMedia('(orientation:portrait)').matches);
 const idle=useRef<ReturnType<typeof setTimeout>|undefined>(undefined),held=useRef(false),targetRef=useRef<number|null>(null);
 const hold=useRef<ReturnType<typeof setTimeout>|undefined>(undefined),previousRate=useRef<number|undefined>(undefined),pointer=useRef<{x:number;y:number}|undefined>(undefined);
 const lastTap=useRef<{time:number;side:''|'back'|'forward'}>({time:0,side:''}),singleTap=useRef<ReturnType<typeof setTimeout>|undefined>(undefined),flashTimer=useRef<ReturnType<typeof setTimeout>|undefined>(undefined),onVideo=useRef(false),visibleAtDown=useRef(true);
 const reveal=()=>{setAwake(true);clearTimeout(idle.current);idle.current=setTimeout(()=>setAwake(false),2800);};
 useEffect(()=>{reveal();return()=>clearTimeout(idle.current);},[playing,open]);
 useEffect(()=>()=>{clearTimeout(singleTap.current);clearTimeout(flashTimer.current);},[]);
 /* 换作品（ratioKey 变化）时改按新作品重摆比例（记忆优先，缺记忆用载荷 ratio 提示）；学到真实比例（元数据或清单提示）后写回记忆。 */
 useEffect(()=>{setRatio(ratioKey?(readStoredRatio(ratioKey)??hintRatio):undefined);},[ratioKey,hintRatio]);
 useEffect(()=>{if(ratioKey&&ratio!==undefined)writeStoredRatio(ratioKey,ratio);},[ratioKey,ratio]);
 const cancelHold=()=>{clearTimeout(hold.current);hold.current=undefined;pointer.current=undefined;if(media&&previousRate.current!==undefined){media.playbackRate=previousRate.current;previousRate.current=undefined;}setBoost(false);};
 useEffect(()=>{if(open)root.current?.querySelector<HTMLButtonElement>('.media-settings header button')?.focus({preventScroll:true});},[open]);
 useEffect(()=>{const picture=root.current?.querySelector('.media-picture');if(!picture)return;let current:HTMLMediaElement|null=null;const attach=()=>{const next=picture.querySelector('video,audio') as HTMLMediaElement|null;if(next!==current){current=next;setMedia(next);}};const observer=new MutationObserver(attach);observer.observe(picture,{childList:true,subtree:true});attach();return()=>observer.disconnect();},[]);
 useEffect(()=>{const element=media;if(!element)return;element.controls=native;
  /* 元数据未到时不回擦比例：记忆值/清单提示值继续撑框，真实尺寸到达即覆盖。 */
  const update=()=>{setPlaying(!element.paused&&!element.ended);setPosition((targetRef.current ?? element.currentTime) || 0);setDuration(Number.isFinite(element.duration)?element.duration:0);setVolume(element.muted?0:element.volume);if(element instanceof HTMLVideoElement&&element.videoHeight)setRatio(element.videoWidth/element.videoHeight);const ranges=element.buffered;let ahead=0;for(let index=0;index<ranges.length;index++){const start=ranges.start(index),stop=ranges.end(index);if(start<=element.currentTime&&element.currentTime<=stop){ahead=stop;break;}if(start>element.currentTime){ahead=start;break;}}setBuffered(ahead);};
  const settled=()=>{targetRef.current=null;setTarget(null);update();};
  const failed=()=>{targetRef.current=null;setTarget(null);update();};
  const events=['timeupdate','durationchange','loadedmetadata','play','pause','ended','volumechange','emptied','progress'];events.forEach(name=>element.addEventListener(name,update));
  const ratioHint=(event:Event)=>{const value=Number((event as CustomEvent).detail);if(Number.isFinite(value)&&value>0)setRatio(value);};
  element.addEventListener('hp:media-ratio',ratioHint);element.addEventListener('seeked',settled);element.addEventListener('error',failed);update();
  return()=>{events.forEach(name=>element.removeEventListener(name,update));element.removeEventListener('hp:media-ratio',ratioHint);element.removeEventListener('seeked',settled);element.removeEventListener('error',failed);targetRef.current=null;element.controls=true;clearTimeout(hold.current);if(previousRate.current!==undefined)element.playbackRate=previousRate.current;};
 },[media,native]);
 useEffect(()=>{const cancel=()=>cancelHold();window.addEventListener('blur',cancel);document.addEventListener('visibilitychange',cancel);return()=>{window.removeEventListener('blur',cancel);document.removeEventListener('visibilitychange',cancel);};},[media]);
 useEffect(()=>{const sync=()=>setRealFull(Boolean(document.fullscreenElement&&document.fullscreenElement===root.current));document.addEventListener('fullscreenchange',sync);return()=>document.removeEventListener('fullscreenchange',sync);},[]);
 useEffect(()=>{const query=matchMedia('(orientation: portrait)');const change=()=>setPortraitViewport(query.matches);query.addEventListener('change',change);return()=>query.removeEventListener('change',change);},[]);
 useEffect(()=>{if(!full)return;document.body.style.overflow='hidden';reveal();return()=>{document.body.style.overflow='';};},[full]);
 useEffect(()=>{const element=media;if(!element)return;return attachMediaSession(element,{title,subtitle,artwork:artworkUrl});},[media,title,subtitle,artworkUrl]);
 const toggle=()=>{if(!media)return;setError('');if(media.paused)void media.play().catch((reason:unknown)=>{
  const name=reason instanceof DOMException?reason.name:'';
  if(name==='NotAllowedError'){setError(t('浏览器拦截了自动播放，请再次点击播放。'));return;}
  const code=media.error?media.error.code:undefined;
  const detail=[name,code?'MediaError '+code:''].filter(Boolean).join(' · ');
  setError(t('播放未能开始，请重试。')+(detail?`（${detail}）`:''));
 });else media.pause();};
 const seek=(value:number)=>{if(!media||!Number.isFinite(value)||!duration)return;const next=Math.max(0,Math.min(duration,value));targetRef.current=next;setTarget(next);setPosition(next);media.currentTime=next;};
 const showFlash=(side:'back'|'forward')=>{setFlash(side);clearTimeout(flashTimer.current);flashTimer.current=setTimeout(()=>setFlash(''),500);};
 const maximize=()=>{cancelHold();if(document.fullscreenElement){void document.exitFullscreen().then(()=>{try{const orientation=screen.orientation as (ScreenOrientation&{unlock?:()=>void})|undefined;if(typeof orientation?.unlock==='function')orientation.unlock();}catch{/* unsupported */}}).catch(()=>{});return;}if(full){carryFull=false;setFull(false);return;}if(document.fullscreenEnabled){carryFull=false;void root.current!.requestFullscreen().then(()=>{const orientation=screen.orientation as (ScreenOrientation&{lock?:(orientation:string)=>Promise<void>})|undefined;if((ratio??0)>1&&typeof orientation?.lock==='function')void orientation.lock('landscape').catch(()=>{/* iOS unsupported */});}).catch(()=>setError(t('全屏不可用')));return;}carryFull=true;setFull(true);};
 const tapAt=(event:React.PointerEvent)=>{const rect=(event.currentTarget as HTMLElement).getBoundingClientRect();const side:''|'back'|'forward'=event.clientX<rect.left+rect.width*.2?'back':event.clientX>rect.left+rect.width*.8?'forward':'';const now=Date.now();
  if(lastTap.current.side===side&&now-lastTap.current.time<300){lastTap.current={time:0,side:''};clearTimeout(singleTap.current);if(side){showFlash(side);seek((media?.currentTime??position)+(side==='back'?-seekStep:seekStep));}else if(coarse)toggle();else maximize();return;}
  lastTap.current={time:now,side};clearTimeout(singleTap.current);
  singleTap.current=setTimeout(()=>{lastTap.current={time:0,side:''};if(!coarse){toggle();return;}
   if(visibleAtDown.current){if(playing){clearTimeout(idle.current);setAwake(false);}return;}
   reveal();},300);};
 const close=()=>{setOpen(false);menuButton.current?.focus();};
 const displayed=realFull||full,playedPct=duration>0?Math.min(100,(target??position)/duration*100):0,bufferedPct=duration>0?Math.min(100,Math.max(playedPct,buffered/duration*100)):0;
 /* Rotate the whole player when a landscape video is maximized on a portrait-held phone; a real device rotation takes over automatically. */
 const rotated=full&&!realFull&&portraitViewport&&(ratio!==undefined?ratio:0)>1;
 return <div ref={root} className={'media-surface'+(audio?' media-surface-audio':'')} data-native={native} data-full={full} data-rotated={rotated} data-controls-visible={audio||awake||!playing||open||focused} data-bar-persistent={persistent||undefined} data-portrait={ratio!==undefined&&ratio<1} onPointerMove={reveal} onFocusCapture={event=>{setFocused(event.target.matches(':focus-visible'));reveal();}} onBlurCapture={event=>{if(!event.currentTarget.contains(event.relatedTarget as Node))setFocused(false);}} style={ratio?{'--media-ratio':ratio} as React.CSSProperties:undefined} tabIndex={0} aria-label={t(audio?'音声播放器':'视频播放器')} onKeyDown={event=>{
  reveal();
  if(event.key==='Escape'&&open){event.preventDefault();close();return;}
  if(event.key==='Escape'&&full){event.preventDefault();carryFull=false;setFull(false);return;}
  if(event.target!==event.currentTarget||open)return;
  if([' ','ArrowLeft','ArrowRight','ArrowUp','ArrowDown'].includes(event.key)){event.preventDefault();cancelHold();if(event.key===' ')toggle();else if(event.key==='ArrowLeft')seek(position-5);else if(event.key==='ArrowRight')seek(position+5);else if(media){media.muted=false;media.volume=Math.max(0,Math.min(1,media.volume+(event.key==='ArrowUp'?.05:-.05)));}}
 }}>
  <div className="media-picture" onPointerDown={event=>{if(native||audio||open||event.button!==0||event.target!==root.current?.querySelector('video'))return;onVideo.current=true;visibleAtDown.current=awake;held.current=false;pointer.current={x:event.clientX,y:event.clientY};event.currentTarget.setPointerCapture(event.pointerId);hold.current=setTimeout(()=>{if(media){held.current=true;previousRate.current=media.playbackRate;media.playbackRate=2;setBoost(true);}},450);}} onPointerMove={event=>{if(pointer.current&&Math.hypot(event.clientX-pointer.current.x,event.clientY-pointer.current.y)>12){held.current=true;cancelHold();}}} onPointerUp={event=>{const consume=held.current||!onVideo.current;cancelHold();held.current=false;onVideo.current=false;if(consume)return;tapAt(event);}} onPointerCancel={cancelHold} onLostPointerCapture={()=>{cancelHold();onVideo.current=false;}}>{children}</div>
  {audio?<div className="audio-now-playing"><div className="audio-artwork">{artwork||<svg viewBox="0 0 100 100" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true"><circle cx="50" cy="50" r="32"/><circle cx="50" cy="50" r="9"/><path d="M50 18a32 32 0 0 1 32 32M50 29a21 21 0 0 1 21 21"/></svg>}</div><div><strong>{title||t('音声')}</strong>{subtitle?<span>{subtitle}</span>:null}</div></div>:null}
  {boost?<span className="media-boost" role="status">2×</span>:null}
  {flash?<span className="media-seek-flash" data-dir={flash} role="status" aria-label={t(flash==='back'?'快退10秒':'快进10秒')}><svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" aria-hidden="true">{flash==='back'?rewindPath:forwardPath}</svg><span>{seekStep}</span></span>:null}
  {media&&!native?<div className="media-control-layer"><div className="media-progress"><input type="range" aria-label={t('播放位置')} min={0} max={duration||1} step={.1} value={Math.min(target??position,duration||1)} disabled={!duration} style={{'--media-played':playedPct+'%','--media-buffered':bufferedPct+'%'} as React.CSSProperties} onChange={event=>seek(Number(event.target.value))}/><span>{time(target??position)} / {duration?time(duration):t('正在加载')}</span></div><div className="media-actions"><button className="media-play" type="button" onClick={toggle} aria-label={t(playing?'暂停':'播放')}><svg width="24" height="24" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">{playing?<path d="M6 4h4v16H6zm8 0h4v16h-4z"/>:<path d="M7 3v18l15-9z"/>}</svg></button>{!audio?<><button className="media-rewind" type="button" aria-label={t('快退10秒')} onClick={()=>{cancelHold();seek((media?.currentTime??position)-seekStep);}}><svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" aria-hidden="true">{rewindPath}</svg><span>{seekStep}</span></button><button className="media-forward" type="button" aria-label={t('快进10秒')} onClick={()=>{cancelHold();seek((media?.currentTime??position)+seekStep);}}><svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" aria-hidden="true">{forwardPath}</svg><span>{seekStep}</span></button></>:null}<label className="media-volume">{t('音量')}<input type="range" aria-label={t('音量')} min={0} max={1} step={.05} value={volume} onChange={event=>{media.muted=false;media.volume=Number(event.target.value);}}/></label>{displayed&&episode?<span className="media-episode" aria-label={episode+' '+t('集')}>{episode}</span>:<button ref={menuButton} type="button" aria-expanded={open} onClick={()=>{cancelHold();setOpen(value=>!value);}}>{t('播放设置')}</button>}{actions}<button type="button" aria-label={t(displayed?'退出最大化':'最大化')} onClick={maximize}><svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" aria-hidden="true">{displayed?collapsePath:expandPath}</svg></button></div></div>:null}
  <section hidden={!open} className="media-settings" aria-label={t('播放设置')}><header><div><strong>{t('播放设置')}</strong>{title?<p>{title}</p>:null}</div><button type="button" onClick={close}>{t('关闭')}</button></header>{settings||<label>{t('播放速度')}<select defaultValue={media?.playbackRate??1} onChange={event=>{if(media)media.playbackRate=Number(event.target.value);}}>{[.5,1,1.25,1.5,2].map(rate=><option key={rate} value={rate}>{rate}×</option>)}</select></label>}{media?.textTracks.length?<label>{t('字幕')}<select defaultValue="-1" onChange={event=>Array.from(media.textTracks).forEach((track,index)=>{track.mode=index===Number(event.target.value)?'showing':'disabled';})}><option value="-1">{t('关闭')}</option>{Array.from(media.textTracks).map((track,index)=><option key={index} value={index}>{track.label||track.language||String(index+1)}</option>)}</select></label>:null}<button type="button" onClick={()=>{setNative(true);setOpen(false);}}>{t('使用浏览器播放控件')}</button></section>
  {native?<button className="media-native-return" onClick={()=>setNative(false)}>{t('恢复播放器控件')}</button>:null}
  {error?<p className="media-control-error" role="alert">{error}</p>:null}
 </div>;
}
