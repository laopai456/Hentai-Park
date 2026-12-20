import {t} from './i18n.js';
const skip=10;
let owner:Symbol|undefined;
/** Registers system playback controls (lock screen, control center, desktop PiP window). navigator.mediaSession is a singleton, so handlers follow the latest playing element; presentation stays owned by MediaSurface. */
export function attachMediaSession(media:HTMLMediaElement,meta:{title?:string;subtitle?:string;artwork?:string}):()=>void{
 if(!('mediaSession' in navigator))return()=>{};
 const session=navigator.mediaSession,mine=Symbol('media-session');
 const state=()=>{if(owner!==mine||typeof session.setPositionState!=='function')return;try{const duration=Number.isFinite(media.duration)?media.duration:0;if(duration&&media.playbackRate>0)session.setPositionState({duration,playbackRate:media.playbackRate,position:Math.min(Math.max(media.currentTime,0),duration)});}catch{/* element unloaded between events */}};
 const actions:readonly [MediaSessionAction,MediaSessionActionHandler][]=[
  ['play',()=>{void media.play().catch(()=>{});}],
  ['pause',()=>media.pause()],
  ['seekbackward',()=>{media.currentTime=Math.max(0,media.currentTime-skip);state();}],
  ['seekforward',()=>{media.currentTime=Math.min(Number.isFinite(media.duration)?media.duration:Infinity,media.currentTime+skip);state();}],
  ['seekto',details=>{if(details.seekTime!==undefined&&Number.isFinite(details.seekTime)){media.currentTime=details.seekTime;state();}}]];
 const register=()=>{
  if(owner===mine)return;
  owner=mine;
  try{session.metadata=new MediaMetadata({title:meta.title||t(media instanceof HTMLVideoElement?'视频播放器':'音声'),artist:meta.subtitle,album:'HentaiPark',artwork:meta.artwork?[{src:meta.artwork}]:[]});}catch{/* metadata unsupported */}
  for(const [name,handler] of actions)try{session.setActionHandler(name,handler);}catch{/* action unsupported */}
  state();
 };
 const onPlay=()=>register();
 media.addEventListener('play',onPlay);
 if(!media.paused)register();
 const update=()=>state();const events=['timeupdate','ratechange','durationchange','play','pause'];
 events.forEach(name=>media.addEventListener(name,update));
 return()=>{
  media.removeEventListener('play',onPlay);
  events.forEach(name=>media.removeEventListener(name,update));
  if(owner!==mine)return;
  owner=undefined;
  for(const [name] of actions)try{session.setActionHandler(name,null);}catch{/* action unsupported */}
 };
}
