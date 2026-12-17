import {randomBytes,randomUUID} from 'node:crypto';
import type {WebDaemon} from './daemon.js';
import type {DatabaseSync} from 'node:sqlite';
import type {FastifyInstance,FastifyRequest} from 'fastify';
import type {SourceCatalog} from './catalog.js';
import type {ContentRouteOptions} from './content-routes.js';
import {contentError,contentObject,contentText} from './content-model.js';
import {GameTransfers,type GameFileTicket} from './game-transfers.js';
import {GameSessions} from './game-sessions.js';
import {join,resolve} from 'node:path';
type Row=Record<string,unknown>;
export function registerSpecialRoutes(app:FastifyInstance,catalog:SourceCatalog,db:DatabaseSync,options:ContentRouteOptions&{dataDirectory?:string;daemon:WebDaemon}){
 const configured=options.dataDirectory??process.env.DATA_DIR??'test/special-content',memory=!db.prepare('PRAGMA database_list').all().some(row=>row.name==='main'&&row.file),directory=memory&&resolve(configured)===process.cwd()?join('test','memory-content-'+randomUUID()):configured,games=new GameSessions(catalog,join(directory,'game-state')),files=new Map<string,GameFileTicket>();
 const transfers=new GameTransfers(db,catalog,join(directory,'game-downloads'));
 app.addHook('onReady',async()=>{await transfers.recover();});
 app.addHook('preClose',()=>transfers.close());app.addHook('onClose',()=>games.closeAll());
 const p=(r:FastifyRequest)=>contentObject(r.params),body=(r:FastifyRequest)=>contentObject(r.body??{}),sig=(r:FastifyRequest)=>options.signal?.(r),source=(r:FastifyRequest)=>contentText(p(r).source,100),work=(r:FastifyRequest)=>contentText(p(r).workId,512);
 app.get('/api/v1/games/:source/:workId/resources',async r=>({...await catalog.gameResources(source(r),work(r),sig(r)),requestId:r.id}));
 app.post('/api/v1/games/:source/:workId/resolve',async r=>{const input=body(r);if(input.confirmed!==true)throw contentError('CONFIRM_REQUIRED',409);const result=await catalog.resolveGameResource(source(r),work(r),contentText(input.resourceId,512),contentText(input.channelId,512),input.consent,sig(r));if(result.kind==='direct'){for(const [id,value]of files)if(value.expires<Date.now())files.delete(id);if(files.size>=1000)throw contentError('RATE_LIMITED',429);const token=randomBytes(32).toString('base64url');files.set(token,{source:source(r),work:work(r),resourceId:String(input.resourceId),channelId:String(input.channelId),extractionCode:result.extractionCode,archivePassword:result.archivePassword,busy:false,url:String(result.url),filename:String(result.filename??'game-resource'),owner:options.sessionId(r),expires:Date.now()+60000});return {...result,url:undefined,downloadUrl:'/api/v1/game-files/'+token,requestId:r.id};}return {...result,requestId:r.id};});
 app.get('/api/v1/game-downloads',async()=>({items:await transfers.list()}));
 app.post('/api/v1/game-files/:token/enqueue',async r=>{
   const token=contentText(p(r).token,128),entry=files.get(token);
   if (!entry || entry.owner!==options.sessionId(r) || entry.expires<=Date.now()) throw contentError('NOT_FOUND',404);
   if (entry.busy) throw contentError('VERSION_CONFLICT',409);
   const task=transfers.start(entry,contentText(body(r).title,512));
   files.delete(token);
   return task;
 });
 app.post('/api/v1/game-downloads/:id/cancel',async r=>{await transfers.cancel(contentText(p(r).id,64));return {cancelled:true};});
 app.delete('/api/v1/game-downloads/:id',async r=>{transfers.remove(contentText(p(r).id,64));return {removed:true};});
 app.get('/api/v1/game-download-files/:id',async(r,reply)=>{
   const {file,filename,bytes}=await transfers.file(contentText(p(r).id,64));
   reply.header('cache-control','private, no-store').header('content-length',bytes).type('application/octet-stream')
     .header('content-disposition',"attachment; filename*=UTF-8''"+encodeURIComponent(filename).replace(/['()*]/g,c=>'%'+c.charCodeAt(0).toString(16)));
   if (r.method==='HEAD'){await file.close();return reply.send();}
   return reply.send(file.createReadStream());
 });
 app.get('/api/v1/game-files/:token',async (r,reply)=>{
   const token=contentText(p(r).token,128),entry=files.get(token);
   reply.header('cache-control','private, no-store');
   const navigation=r.method==='GET' && r.headers.accept?.includes('text/html');
   if(!entry || entry.owner!==options.sessionId(r)){
     if(navigation)return reply.redirect('/game-download',303);
     throw contentError('NOT_FOUND',404);
   }
   const recovery=(retry:boolean)=>{
     const fields=new URLSearchParams({source:entry.source,work:entry.work});
     if(retry)fields.set('ticket',token);
     return reply.redirect('/game-download#'+fields.toString(),303);
   };
   if(entry.expires<=Date.now()){
     files.delete(token);
     if(navigation)return recovery(false);
     throw contentError('NOT_FOUND',404);
   }
   if(r.method==='HEAD')return reply.code(204).send();
   if(entry.busy){
     if(navigation)return recovery(true);
     throw contentError('VERSION_CONFLICT',409);
   }
   entry.busy=true;
   try{
     const response=await catalog.fetchAsset(entry.source,entry.url,sig(r));
     if(!response.ok || !response.body){
       await response.body?.cancel();
       const stale=[401,403,404,410].includes(response.status);
       if(stale)files.delete(token);
       if(navigation){entry.busy=false;return recovery(!stale);}
       throw contentError('HTTP',502);
     }
     let bytes=0;
     const stream=response.body.pipeThrough(new TransformStream<Uint8Array,Uint8Array>({
       transform(chunk,controller){
         bytes+=chunk.length;
         if(bytes>8*1024*1024*1024)throw contentError('RESOURCE_LIMIT',413);
         controller.enqueue(chunk);
       },
     }));
     reply.raw.once('finish',()=>files.delete(token));
     reply.raw.once('close',()=>{entry.busy=false;});
     reply.header('content-type','application/octet-stream').header('content-disposition',"attachment; filename*=UTF-8''"+encodeURIComponent(entry.filename.replace(/[\r\n/\\]/g,'_')));
     return reply.send(stream);
   }catch(error){
     entry.busy=false;
     if(navigation)return recovery(files.has(token));
     throw error;
   }
 });
 app.post('/api/v1/games/:source/:workId/play',async r=>({...await games.open(source(r),work(r),options.sessionId(r),await catalog.onlineGame(source(r),work(r),options.sessionId(r),sig(r)),sig(r)),requestId:r.id}));
 app.get('/api/v1/game-sessions/:gameId/frame',async(r,reply)=>reply.type('image/jpeg').header('cache-control','private, no-store').send(await games.frame(contentText(p(r).gameId,128),options.sessionId(r))));
 app.get('/api/v1/game-sessions/:gameId/audio',async(r,reply)=>games.audio(contentText(p(r).gameId,128),options.sessionId(r),reply));
 app.post('/api/v1/game-sessions/:gameId/input',async r=>games.input(contentText(p(r).gameId,128),options.sessionId(r),body(r)));
 app.get('/api/v1/game-sessions/:gameId/saves',async r=>games.exportSaves(contentText(p(r).gameId,128),options.sessionId(r)));
 app.post('/api/v1/game-sessions/:gameId/saves',async r=>games.importSaves(contentText(p(r).gameId,128),options.sessionId(r),body(r)));
 app.post('/api/v1/game-sessions/:gameId/close',async r=>{await games.closeOwned(contentText(p(r).gameId,128),options.sessionId(r));return {closed:true};});
 return {games,async revokeSession(owner:string){for(const [id,value]of files)if(value.owner===owner)files.delete(id);await games.revoke(owner);},async revokeSource(source:string){for(const [id,value]of files)if(value.source===source)files.delete(id);await games.revokeSource(source);}};
}
