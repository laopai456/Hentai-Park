import {createInflate,inflateSync} from 'node:zlib';
import type {Inflate} from 'node:zlib';
import {Transform} from 'node:stream';
const invalid=()=>Object.assign(new Error('Invalid media envelope'),{code:'PARSE',statusCode:502,publicError:true,causeCategory:'source',retryable:false});
const PNG_SIG=Buffer.from([137,80,78,71,13,10,26,10]);
/** Shared protocol decoder; bounds the decoded data before parsing or decryption. */
export function unwrapHlsResource(input:Uint8Array,maxBytes:number):Buffer {
 const bytes=Buffer.from(input);if(!bytes.subarray(0,8).equals(PNG_SIG)){if(bytes.length>maxBytes)throw invalid();return bytes;}
 for(let offset=8;offset+12<=bytes.length;){const length=bytes.readUInt32BE(offset);if(length>64*1024*1024||offset+12+length>bytes.length)throw invalid();if(bytes.toString('ascii',offset+4,offset+8)==='roUd'){if(length<1)throw invalid();const flag=bytes[offset+8];if(flag&~1)throw invalid();const payload=bytes.subarray(offset+9,offset+8+length);let out:Buffer;try{out=flag&1?inflateSync(payload,{maxOutputLength:maxBytes}):payload;}catch{throw invalid();}if(!out.length||out.length>maxBytes)throw invalid();return out;}offset+=length+12;}throw invalid();
}

/** 流式信封解包：边收边解析块头，找到 roUd 即流式 inflate/透传，首字节不再等待整段缓冲。
 * 输出上限 maxBytes；找不到 roUd 或截断即失败；非信封输入原样透传。 */
export function createHlsResourceUnwrapStream(maxBytes:number):Transform {
 let stage:'magic'|'header'|'skip'|'payload'|'raw'|'inflating'|'done'='magic';
 let acc=Buffer.alloc(0),skipLeft=0,dataLeft=0,failed=false;
 let inflater:Inflate|null=null;
 const stream=new Transform({
  transform(chunk:Buffer,_enc,callback){
   let rest=chunk;
   const fail=()=>{if(failed)return;failed=true;stream.destroy(invalid());callback(invalid());};
   try{
    while(rest.length&&!failed){
     if(stage==='done'){rest=Buffer.alloc(0);break;}
     if(stage==='magic'){
      acc=Buffer.concat([acc,rest]);rest=Buffer.alloc(0);
      if(acc.length<8)break;
      if(!acc.subarray(0,8).equals(PNG_SIG)){stream.push(acc);stage='done';break;}
      rest=acc.subarray(8);acc=Buffer.alloc(0);stage='header';continue;
     }
     if(stage==='header'){
      acc=Buffer.concat([acc,rest]);rest=Buffer.alloc(0);
      if(acc.length<8)break;
      const length=acc.readUInt32BE(0);
      if(length>64*1024*1024)return fail();
      const type=acc.toString('ascii',4,8);
      rest=acc.subarray(8);acc=Buffer.alloc(0);
      if(type==='roUd'){if(length<1)return fail();dataLeft=length-1;stage='payload';continue;}
      skipLeft=length+4;stage='skip';continue;
     }
     if(stage==='skip'){
      const drop=Math.min(rest.length,skipLeft);
      rest=rest.subarray(drop);skipLeft-=drop;
      if(!skipLeft)stage='header';
      continue;
     }
     if(stage==='payload'){
      const take=Math.min(rest.length,dataLeft+1-acc.length);
      acc=Buffer.concat([acc,rest.subarray(0,take)]);
      rest=rest.subarray(take);
      if(acc.length<1)break;
      const flag=acc[0]!;if(flag&~1)return fail();
      const data=acc.subarray(1);acc=Buffer.alloc(0);
      if(flag&1){
       inflater=createInflate({maxOutputLength:maxBytes});
       inflater.on('data',(piece:Buffer)=>{if(!failed&&piece.length)stream.push(piece);});
       inflater.on('error',()=>{if(!failed){failed=true;stream.destroy(invalid());}});
       stage='inflating';
       if(data.length)inflater.write(data);
       continue;
      }
      if(dataLeft>maxBytes)return fail();
      if(data.length)stream.push(data);
      stage='raw';
      continue;
     }
     if(stage==='raw'){
      const take=Math.min(rest.length,dataLeft);
      if(take)stream.push(rest.subarray(0,take));
      rest=rest.subarray(take);dataLeft-=take;
      if(!dataLeft)stage='done';
      continue;
     }
     if(stage==='inflating'){
      const take=Math.min(rest.length,dataLeft);
      if(take)inflater!.write(rest.subarray(0,take));
      rest=rest.subarray(take);dataLeft-=take;
      if(!dataLeft){inflater!.end();stage='done';}
      continue;
     }
    }
    callback(null);
   }catch(error){callback(error as Error);}
  },
  flush(callback){
   if(failed)return callback();
   if(stage==='raw'||stage==='done')return callback();
   // 魔数不足 8 字节的非信封小输入按透传处理；其余（未找到 roUd / 截断）一律无效
   if(stage==='magic'){if(acc.length)stream.push(acc);return callback();}
   callback(invalid());
  },
 });
 return stream;
}
