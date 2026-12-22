// 出口模式端点（本地分流器配套）：clients/web/.env 配置 EGRESS_MODE_FILE 后，
// GET/POST /api/v1/egress 读写分流器模式文件——test/proxy-router.mjs 按 mtime 热加载，
// 原子写回后新连接立即改走新出口，无需重启实例。未配置一律 404，前台整体隐藏，
// 其他部署零影响。EGRESS_UPSTREAMS 只服务测速，值可含凭据，只存本地 .env，不入仓库。
import {mkdir,readFile,rename,writeFile} from 'node:fs/promises';
import net from 'node:net';
import tls from 'node:tls';
import {randomUUID} from 'node:crypto';
import {basename,dirname,join,resolve} from 'node:path';
import type {FastifyInstance} from 'fastify';
type Row=Record<string,unknown>;
const MODES=['split','mihomo','tokyo'] as const;
type EgressMode=(typeof MODES)[number];
const isMode=(value:string):value is EgressMode=>MODES.includes(value as EgressMode);
const TEST_HOST='speed.cloudflare.com';
const TEST_BYTES=4_000_000;
const TEST_TIMEOUT_MS=15_000;
const fail=(code:string,statusCode:number)=>Object.assign(new Error(code),{code,statusCode,publicError:true,causeCategory:'validation'});
const modeFile=()=>{const value=process.env.EGRESS_MODE_FILE?.trim();return value?resolve(value):undefined;};

// 与分流器同口径：缺文件、空值或非法值一律按默认 split 上报。
async function currentMode(file:string):Promise<EgressMode>{
  try{
    const raw=(await readFile(file,'utf8')).trim().toLowerCase();
    return isMode(raw)?raw:'split';
  }catch{return 'split';}
}

type Upstream={name:string;host:string;port:number;auth:string|null;broken:boolean};
function parseProxyUrl(name:string,url:string):Upstream{
  const upstream:Upstream={name,host:'',port:0,auth:null,broken:false};
  try{
    const parsed=new URL(url);
    if(parsed.protocol!=='http:'||!parsed.hostname||!parsed.port)throw new Error('CONFIG');
    upstream.host=parsed.hostname;upstream.port=Number(parsed.port);
    if(parsed.username)upstream.auth='Basic '+Buffer.from(`${decodeURIComponent(parsed.username)}:${decodeURIComponent(parsed.password)}`).toString('base64');
  }catch{upstream.broken=true;}
  return upstream;
}
// EGRESS_UPSTREAMS：分号分隔的 name=代理地址 列表。名字进响应，地址只用于建连接。
function parseUpstreams():Upstream[]|undefined{
  const raw=process.env.EGRESS_UPSTREAMS?.trim();
  if(!raw)return undefined;
  const items:Upstream[]=[];
  for(const part of raw.split(';')){
    const at=part.indexOf('=');
    const name=at<0?'':part.slice(0,at).trim();
    if(!/^[A-Za-z0-9_-]{1,32}$/.test(name))continue;
    items.push(parseProxyUrl(name,at<0?'':part.slice(at+1).trim()));
  }
  return items;
}
// 实例实际出口（WEB_HTTP_PROXY）：离线提示与测速首项都探测它；URL 解析失败按未配置处理。
function proxyUpstream():Upstream|undefined{
  const raw=process.env.WEB_HTTP_PROXY?.trim();
  if(!raw)return undefined;
  const upstream=parseProxyUrl('router',raw);
  return upstream.broken?undefined:upstream;
}
// TCP 探测出口端口；未配置出口时恒为在线（无探测对象）。
function probeProxy(timeoutMs=1200):Promise<boolean>{
  const target=proxyUpstream();
  if(!target)return Promise.resolve(true);
  return new Promise((resolve)=>{
    const socket=net.connect(target.port,target.host);
    socket.setTimeout(timeoutMs);
    socket.once('connect',()=>{socket.destroy();resolve(true);});
    socket.once('error',()=>resolve(false));
    socket.once('timeout',()=>{socket.destroy();resolve(false);});
  });
}

// 等待套接字事件；error/close 都按当前阶段失败收口，总超时由外层统一销毁并带 TIMEOUT。
function socketEvent(socket:net.Socket,event:string,code:string,map?:(error:NodeJS.ErrnoException)=>string):Promise<void>{
  return new Promise((resolve,reject)=>{
    const detach=()=>{socket.off(event,onEvent);socket.off('error',onError);socket.off('close',onClose);};
    const onEvent=()=>{detach();resolve();};
    const onError=(raw:NodeJS.ErrnoException)=>{detach();reject(Object.assign(raw,{code:map&&raw.syscall?map(raw):String(raw.code??code)}));};
    const onClose=()=>onError(Object.assign(new Error(code),{code}));
    socket.once(event,onEvent);socket.once('error',onError);socket.once('close',onClose);
  });
}
const mapConnect=(error:NodeJS.ErrnoException)=>/^(ECONNREFUSED|EHOSTUNREACH|ENETUNREACH|ENOTFOUND|EAI_AGAIN)$/.test(String(error.code))?'PROXY_UNREACHABLE':'PROXY_ERROR';

// 经代理 CONNECT 到测速站点；代理拒绝或回垃圾按 PROXY_REJECTED 收口。
async function tunnel(socket:net.Socket,upstream:Upstream):Promise<void>{
  socket.write(`CONNECT ${TEST_HOST}:443 HTTP/1.1\r\nHost: ${TEST_HOST}:443\r\n${upstream.auth?`Proxy-Authorization: ${upstream.auth}\r\n`:''}\r\n`);
  await new Promise<void>((resolve,reject)=>{
    let buffer=Buffer.alloc(0);
    const detach=()=>{socket.off('data',onData);socket.off('error',onError);socket.off('close',onClose);};
    const settle=(code:string)=>{detach();reject(Object.assign(new Error(code),{code}));};
    const onData=(chunk:Buffer)=>{
      buffer=Buffer.concat([buffer,chunk]);
      const end=buffer.indexOf('\r\n\r\n');
      if(end<0){if(buffer.length>16384)settle('PROXY_REJECTED');return;}
      detach();
      if(/^HTTP\/1\.\d 200/.test(buffer.toString('utf8',0,buffer.indexOf('\r\n'))))resolve();
      else settle('PROXY_REJECTED');
    };
    const onError=(raw:NodeJS.ErrnoException)=>{detach();reject(Object.assign(raw,{code:raw.syscall?'PROXY_ERROR':String(raw.code??'PROXY_ERROR')}));};
    const onClose=()=>settle('CONNECT_TIMEOUT');
    socket.on('data',onData);socket.once('error',onError);socket.once('close',onClose);
  });
}

// 明文 GET 用 HTTP/1.0 发出：响应不分块，读到连接关闭即全部正文。
function download(socket:tls.TLSSocket):Promise<{bytes:number;ms:number}>{
  const started=Date.now();
  return new Promise((resolve,reject)=>{
    let buffer=Buffer.alloc(0),body=0,headers=false;
    const detach=()=>{socket.off('data',onData);socket.off('error',onError);socket.off('close',onClose);};
    const settle=(code?:string)=>{detach();code?reject(Object.assign(new Error(code),{code})):resolve({bytes:body,ms:Date.now()-started});};
    const onData=(chunk:Buffer)=>{
      if(headers){body+=chunk.length;if(body>=TEST_BYTES)settle();return;}
      buffer=Buffer.concat([buffer,chunk]);
      const end=buffer.indexOf('\r\n\r\n');
      if(end<0){if(buffer.length>16384)settle('HTTP_STATUS');return;}
      headers=true;
      if(!/^HTTP\/1\.\d 200/.test(buffer.toString('utf8',0,buffer.indexOf('\r\n')))){settle('HTTP_STATUS');return;}
      body+=buffer.length-(end+4);
      if(body>=TEST_BYTES)settle();
    };
    const onError=(raw:NodeJS.ErrnoException)=>settle(raw.syscall?'NETWORK':String(raw.code??'NETWORK'));
    const onClose=()=>{if(!headers)settle('NETWORK');else if(body>=TEST_BYTES)settle();else settle('INCOMPLETE');};
    socket.write(`GET /__down?bytes=${TEST_BYTES} HTTP/1.0\r\nHost: ${TEST_HOST}\r\nUser-Agent: HentaiPark-EgressProbe\r\n\r\n`);
    socket.on('data',onData);socket.once('error',onError);socket.once('close',onClose);
  });
}

// 总钟 15 秒覆盖建隧道+下载；到期销毁当前套接字，挂起阶段按 TIMEOUT 收口。
async function speedtestUpstream(upstream:Upstream):Promise<Row>{
  const started=Date.now();
  const summarize=(extra:Row):Row=>({name:upstream.name,ms:Date.now()-started,...extra});
  if(upstream.broken)return summarize({ok:false,error:'CONFIG'});
  let socket:net.Socket|null=null;
  const deadline=setTimeout(()=>socket?.destroy(Object.assign(new Error('TIMEOUT'),{code:'TIMEOUT'})),TEST_TIMEOUT_MS);
  try{
    const raw=net.connect(upstream.port,upstream.host);
    socket=raw;
    await socketEvent(raw,'connect','CONNECT_TIMEOUT',mapConnect);
    await tunnel(raw,upstream);
    const secure=tls.connect({socket:raw,servername:TEST_HOST});
    socket=secure;
    await socketEvent(secure,'secureConnect','TLS_FAILED');
    const {bytes,ms}=await download(secure);
    return summarize({ok:true,mbps:Math.round(bytes*8/(Math.max(ms,1)*1000)*10)/10,ms});
  }catch(error){
    return summarize({ok:false,error:String((error as {code?:unknown}).code??'NETWORK')});
  }finally{
    clearTimeout(deadline);
    socket?.destroy();
  }
}

export function registerEgressRoutes(router:FastifyInstance){
  router.get('/egress',async request=>{
    const file=modeFile();
    if(!file)throw fail('NOT_FOUND',404);
    return {available:true,mode:await currentMode(file),proxyOnline:await probeProxy(),requestId:request.id};
  });
  // 原子写：同目录临时文件+rename，分流器 mtime 监听即时生效，并发写最后落盘者胜出。
  router.post('/egress',async request=>{
    const file=modeFile();
    if(!file)throw fail('NOT_FOUND',404);
    const body=(request.body&&typeof request.body==='object'&&!Array.isArray(request.body)?request.body:{}) as Row;
    const mode=body.mode;
    if(typeof mode!=='string'||!isMode(mode))throw fail('BAD_REQUEST',400);
    const directory=dirname(file);
    await mkdir(directory,{recursive:true});
    const temp=join(directory,`.${basename(file)}.${process.pid}.${randomUUID()}.tmp`);
    await writeFile(temp,`${mode}\n`,'utf8');
    await rename(temp,file);
    return {mode,requestId:request.id};
  });
  router.post('/egress/speedtest',async request=>{
    const configured=parseUpstreams();
    const proxy=proxyUpstream();
    if(!modeFile()||(!configured&&!proxy))throw fail('NOT_FOUND',404);
    const upstreams=configured??[];
    // router=实例实际出口整链实测（按当前模式转发），放最前；与清单重名时跳过避免同名重复项。
    if(proxy&&!upstreams.some(item=>item.name===proxy.name))upstreams.unshift(proxy);
    if(!upstreams.length)throw fail('NOT_FOUND',404);
    return {items:await Promise.all(upstreams.map(speedtestUpstream)),requestId:request.id};
  });
}
