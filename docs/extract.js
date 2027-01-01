// Browser port of build/extract.py + swflib.py + shapes.py.
// Turns a Flash Lite SWF into the JSON the JS runtime plays, plus the
// bitmap/sound payloads as in-memory bytes. The Python tool writes those as
// sidecar files next to the JSON; in the browser they stay in a Map and the
// caller turns them into blob URLs (or a zip).
"use strict";

(function(global){
const TAGS = {
  0:'End',1:'ShowFrame',2:'DefineShape',3:'PlaceObject',4:'RemoveObject',
  6:'DefineBits',8:'JPEGTables',9:'SetBackgroundColor',10:'DefineFont',
  11:'DefineText',12:'DoAction',13:'DefineFontInfo',14:'DefineSound',
  15:'StartSound',18:'SoundStreamHead',19:'SoundStreamHead2',
  20:'DefineBitsLossless',21:'DefineBitsJPEG2',22:'DefineShape2',
  24:'Protect',26:'PlaceObject2',28:'RemoveObject2',32:'DefineShape3',
  33:'DefineText2',34:'DefineButton2',35:'DefineBitsJPEG3',
  36:'DefineBitsLossless2',37:'DefineEditText',39:'DefineSprite',
  43:'FrameLabel',45:'SoundStreamBlock',46:'DefineMorphShape',
  48:'DefineFont2',56:'ExportAssets',57:'ImportAssets',59:'DoInitAction',
  60:'DefineVideoStream',69:'FileAttributes',70:'PlaceObject3',
  73:'DefineFontAlignZones',74:'CSMTextSettings',75:'DefineFont3',
  76:'SymbolClass',77:'Metadata',78:'DefineScalingGrid',82:'DoABC',
  83:'DefineShape4',84:'DefineMorphShape2',86:'DefineSceneAndFrameLabelData',
  87:'DefineBinaryData',88:'DefineFontName',89:'StartSound2',
  90:'DefineBitsJPEG4',91:'DefineFont4'
};

const ACTIONS = {
  0x00:'End',0x04:'NextFrame',0x05:'PrevFrame',0x06:'Play',
  0x07:'Stop',0x08:'ToggleQuality',0x09:'StopSounds',0x0A:'Add',
  0x0B:'Subtract',0x0C:'Multiply',0x0D:'Divide',0x0E:'Equals',
  0x0F:'Less',0x10:'And',0x11:'Or',0x12:'Not',0x13:'StringEquals',
  0x14:'StringLength',0x15:'StringExtract',0x17:'Pop',0x18:'ToInteger',
  0x1C:'GetVariable',0x1D:'SetVariable',0x20:'SetTarget2',
  0x21:'StringAdd',0x22:'GetProperty',0x23:'SetProperty',
  0x24:'CloneSprite',0x25:'RemoveSprite',0x26:'Trace',0x27:'StartDrag',
  0x28:'EndDrag',0x29:'StringLess',0x2A:'Throw',0x2B:'CastOp',
  0x2C:'ImplementsOp',0x2D:'FsCommand2',0x30:'RandomNumber',
  0x31:'MbStringLength',0x32:'CharToAscii',0x33:'AsciiToChar',
  0x34:'GetTime',0x35:'MbStringExtract',0x36:'MbCharToAscii',
  0x37:'MbAsciiToChar',0x3A:'Delete',0x3B:'Delete2',0x3C:'DefineLocal',
  0x3D:'CallFunction',0x3E:'Return',0x3F:'Modulo',0x40:'NewObject',
  0x41:'DefineLocal2',0x42:'InitArray',0x43:'InitObject',0x44:'TypeOf',
  0x45:'TargetPath',0x46:'Enumerate',0x47:'Add2',0x48:'Less2',
  0x49:'Equals2',0x4A:'ToNumber',0x4B:'ToString',0x4C:'PushDuplicate',
  0x4D:'StackSwap',0x4E:'GetMember',0x4F:'SetMember',0x50:'Increment',
  0x51:'Decrement',0x52:'CallMethod',0x53:'NewMethod',0x54:'InstanceOf',
  0x55:'Enumerate2',0x60:'BitAnd',0x61:'BitOr',0x62:'BitXor',
  0x63:'BitLShift',0x64:'BitRShift',0x65:'BitURShift',
  0x66:'StrictEquals',0x67:'Greater',0x68:'StringGreater',
  0x69:'Extends',
  0x81:'GotoFrame',0x83:'GetURL',0x87:'StoreRegister',
  0x88:'ConstantPool',0x89:'StrictMode',0x8A:'WaitForFrame',
  0x8B:'SetTarget',0x8C:'GoToLabel',0x8D:'WaitForFrame2',
  0x8E:'DefineFunction2',0x8F:'Try',0x94:'With',
  0x96:'Push',0x99:'Jump',0x9A:'GetUrl2',0x9B:'DefineFunction',
  0x9D:'If',0x9E:'Call',0x9F:'GotoFrame2'
};

const VER = {2:1, 22:2, 32:3};
// Python reads DRAW_MODE from the environment; layeridx is its default and the
// only mode the shipped JSONs were built with.
const DRAW_MODE = 'layeridx';

// ---------- bytes ----------
const SJIS = new TextDecoder('shift_jis');   // stand-in for Python cp932
function dec(b){ return SJIS.decode(b); }

function u16(d,p){ return (d[p] | (d[p+1]<<8)) >>> 0; }
function i16(d,p){ const v = d[p] | (d[p+1]<<8); return (v & 0x8000) ? v - 0x10000 : v; }
function u32(d,p){ return (d[p] | (d[p+1]<<8) | (d[p+2]<<16) | (d[p+3]<<24)) >>> 0; }
function f32(d,p){ return new DataView(d.buffer, d.byteOffset+p, 4).getFloat32(0,true); }
function f64(d,p){ return new DataView(d.buffer, d.byteOffset+p, 8).getFloat64(0,true); }
function i32(d,p){ return new DataView(d.buffer, d.byteOffset+p, 4).getInt32(0,true); }

function concat(){
  let n=0; for(const a of arguments) n+=a.length;
  const out=new Uint8Array(n);
  let o=0; for(const a of arguments){ out.set(a,o); o+=a.length; }
  return out;
}
function bytesOf(str){
  const out=new Uint8Array(str.length);
  for(let i=0;i<str.length;i++) out[i]=str.charCodeAt(i)&0xff;
  return out;
}

async function inflate(u8){
  const s=new Blob([u8]).stream().pipeThrough(new DecompressionStream('deflate'));
  return new Uint8Array(await new Response(s).arrayBuffer());
}
async function deflate(u8){
  const s=new Blob([u8]).stream().pipeThrough(new CompressionStream('deflate'));
  return new Uint8Array(await new Response(s).arrayBuffer());
}
async function deflateRaw(u8){
  const s=new Blob([u8]).stream().pipeThrough(new CompressionStream('deflate-raw'));
  return new Uint8Array(await new Response(s).arrayBuffer());
}

const CRC_T=(function(){
  const t=new Uint32Array(256);
  for(let n=0;n<256;n++){ let c=n; for(let k=0;k<8;k++) c=(c&1)?(0xEDB88320^(c>>>1)):(c>>>1); t[n]=c>>>0; }
  return t;
})();
function crc32(u8){
  let c=0xFFFFFFFF;
  for(let i=0;i<u8.length;i++) c=CRC_T[(c^u8[i])&0xFF]^(c>>>8);
  return (c^0xFFFFFFFF)>>>0;
}

// %.3f of a/255 — same rounding Python's printf-style formatting does here
function rgba(r,g,b,a){
  return 'rgba('+r+','+g+','+b+','+(a/255).toFixed(3)+')';
}

// ---------- PNG (DefineBitsLossless) ----------
async function encodePng(w,h,pix){
  const stride=w*4;
  const raw=new Uint8Array(h*(stride+1));
  for(let y=0;y<h;y++){
    raw[y*(stride+1)]=0;
    raw.set(pix.subarray(y*stride,(y+1)*stride), y*(stride+1)+1);
  }
  const idat=await deflate(raw);
  function chunk(type,data){
    const t=bytesOf(type);
    const len=new Uint8Array(4); new DataView(len.buffer).setUint32(0,data.length);
    const crc=new Uint8Array(4); new DataView(crc.buffer).setUint32(0,crc32(concat(t,data)));
    return concat(len,t,data,crc);
  }
  const ihdr=new Uint8Array(13);
  const dv=new DataView(ihdr.buffer);
  dv.setUint32(0,w); dv.setUint32(4,h);
  ihdr[8]=8; ihdr[9]=6;   // 8-bit RGBA
  return concat(
    new Uint8Array([137,80,78,71,13,10,26,10]),
    chunk('IHDR',ihdr), chunk('IDAT',idat), chunk('IEND',new Uint8Array(0))
  );
}

// ---------- bit reader ----------
class Bits{
  constructor(d,p){ this.d=d; this.p=p||0; this.bit=0; }
  align(){ if(this.bit){ this.bit=0; this.p++; } }
  ub(n){
    let v=0;
    for(let i=0;i<n;i++){
      v=(v<<1)|((this.d[this.p]>>(7-this.bit))&1);
      this.bit++;
      if(this.bit===8){ this.bit=0; this.p++; }
    }
    return v>>>0;
  }
  sb(n){
    let v=this.ub(n);
    if(n && v>=Math.pow(2,n-1)) v-=Math.pow(2,n);
    return v;
  }
  u8(){ this.align(); const v=this.d[this.p]; this.p++; return v; }
  u16(){ this.align(); const v=u16(this.d,this.p); this.p+=2; return v; }
  u32(){ this.align(); const v=u32(this.d,this.p); this.p+=4; return v; }
  rect(){
    this.align();
    const nb=this.ub(5);
    const r=[this.sb(nb),this.sb(nb),this.sb(nb),this.sb(nb)];
    this.align();
    return r;
  }
  matrix(){
    this.align();
    const m=[1,0,0,1,0,0];
    if(this.ub(1)){ const nb=this.ub(5); m[0]=this.sb(nb)/65536.0; m[3]=this.sb(nb)/65536.0; }
    if(this.ub(1)){ const nb=this.ub(5); m[1]=this.sb(nb)/65536.0; m[2]=this.sb(nb)/65536.0; }
    const nb=this.ub(5); m[4]=this.sb(nb); m[5]=this.sb(nb);
    this.align();
    return m;
  }
}

// ---------- swflib ----------
function readRect(body,pos){
  const nbits=body[pos]>>3;
  let p=pos*8+5;
  const vals=[];
  for(let i=0;i<4;i++){
    let v=0;
    for(let k=0;k<nbits;k++){ v=(v<<1)|((body[p>>3]>>(7-(p&7)))&1); p++; }
    if(v & (1<<(nbits-1))) v-=1<<nbits;
    vals.push(v);
  }
  return [vals, (p+7)>>3];
}

async function parseSwf(raw){
  const sig=String.fromCharCode(raw[0],raw[1],raw[2]);
  let body;
  if(sig==='CWS') body=await inflate(raw.subarray(8));
  else if(sig==='FWS') body=raw.subarray(8);
  else throw new Error('unsupported signature '+sig);
  const version=raw[3];
  const rr=readRect(body,0), rect=rr[0];
  let pos=rr[1];
  const fpsraw=u16(body,pos);
  let frate=fpsraw/256.0;
  if(frate===Math.floor(frate)) frate=Math.floor(frate);
  const framecount=u16(body,pos+2);
  pos+=4;
  const tags=[];
  while(pos+2<=body.length){
    const h=u16(body,pos); pos+=2;
    const code=h>>6;
    let ln=h&0x3F;
    if(ln===0x3F){ ln=u32(body,pos); pos+=4; }
    tags.push({code:code, name:TAGS[code]||('U'+code), body:body.subarray(pos,pos+ln)});
    pos+=ln;
    if(code===0) break;
  }
  return {version:version, frate:frate, rect:rect, framecount:framecount, tags:tags};
}

function cstr(data,pos){
  let end=pos;
  while(end<data.length && data[end]!==0) end++;
  if(end>=data.length) throw new Error('unterminated string at '+pos);
  return [dec(data.subarray(pos,end)), end+1];
}

function parsePushPayload(data){
  const vals=[];
  let p=0;
  const n=data.length;
  while(p<n){
    const t=data[p]; p++;
    if(t===0){ const r=cstr(data,p); vals.push(['str',r[0]]); p=r[1]; }
    else if(t===1){ vals.push(['float',f32(data,p)]); p+=4; }
    else if(t===2){ vals.push(['null',null]); }
    else if(t===3){ vals.push(['undef',null]); }
    else if(t===4){ vals.push(['reg',data[p]]); p+=1; }
    else if(t===5){ vals.push(['bool',!!data[p]]); p+=1; }
    else if(t===6){ vals.push(['double',f64(data,p)]); p+=8; }
    else if(t===7){ vals.push(['int',i32(data,p)]); p+=4; }
    else if(t===8){ vals.push(['c8',data[p]]); p+=1; }
    else if(t===9){ vals.push(['c16',u16(data,p)]); p+=2; }
    else { vals.push(['?'+t,null]); break; }
  }
  return vals;
}

function* disasm(code){
  let p=0;
  const n=code.length;
  while(p<n){
    const addr=p;
    const op=code[p]; p++;
    if(op===0x00){ yield [addr,'End',null]; return; }
    let data;
    if(op>=0x80){
      if(p+2>n) return;
      const ln=u16(code,p); p+=2;
      data=code.subarray(p,p+ln);
      p+=ln;
    } else data=new Uint8Array(0);
    const name=ACTIONS[op]||('Op'+op.toString(16).toUpperCase().padStart(2,'0'));
    let arg=null;
    if(name==='Push') arg=parsePushPayload(data);
    else if(name==='Jump'||name==='If') arg=(data.length>=2)?i16(data,0):0;
    else if(name==='GotoFrame') arg=(data.length>=2)?u16(data,0):0;
    else if(name==='GoToLabel'||name==='SetTarget') arg=dec(data.subarray(0, data.indexOf(0)>=0?data.indexOf(0):data.length));
    else if(name==='GotoFrame2') arg=data.length?data[0]:0;
    else if(name==='GetURL'){
      const r=cstr(data,0); const t=cstr(data,r[1]);
      arg=[r[0],t[0]];
    }
    else if(name==='WaitForFrame'){
      const frame=(data.length>=2)?u16(data,0):0;
      const skip=(data.length>=3)?data[2]:0;
      arg=[frame,skip];
    }
    yield [addr,name,arg];
  }
}

// ---------- shapes ----------
function rgb(b){ return '#'+hex2(b.u8())+hex2(b.u8())+hex2(b.u8()); }
function hex2(v){ return v.toString(16).padStart(2,'0'); }
function rgbaOf(b){ const r=b.u8(),g=b.u8(),bl=b.u8(),a=b.u8(); return rgba(r,g,bl,a); }

function gradient(b,hasAlpha){
  b.align();
  const info=b.u8();
  const n=info&0x0f;
  const stops=[];
  for(let i=0;i<n;i++){
    const ratio=b.u8()/255.0;
    const col=hasAlpha?rgbaOf(b):rgb(b);
    stops.push([ratio,col]);
  }
  return stops;
}

function parseFillstyle(b,hasAlpha){
  const t=b.u8();
  const fs={type:t};
  if(t===0x00){ fs.color=hasAlpha?rgbaOf(b):rgb(b); fs.kind='solid'; }
  else if(t===0x10||t===0x12||t===0x13){
    fs.matrix=b.matrix(); fs.stops=gradient(b,hasAlpha);
    fs.kind=(t===0x10)?'linear':'radial';
  }
  else if(t===0x40||t===0x41||t===0x42||t===0x43){
    fs.bitmapId=b.u16(); fs.matrix=b.matrix(); fs.kind='bitmap';
  }
  else fs.kind='unknown';
  return fs;
}

function parseFillarray(b,hasAlpha,shapeVer){
  let n=b.u8();
  if(n===0xff && shapeVer>=2) n=b.u16();
  const out=[];
  for(let i=0;i<n;i++) out.push(parseFillstyle(b,hasAlpha));
  return out;
}

function parseLinearray(b,hasAlpha,shapeVer){
  let n=b.u8();
  if(n===0xff && shapeVer>=2) n=b.u16();
  const arr=[];
  for(let i=0;i<n;i++){
    const w=b.u16();
    const col=hasAlpha?rgbaOf(b):rgb(b);
    arr.push({width:w,color:col});
  }
  return arr;
}

function parseShape(body,shapeVer){
  const hasAlpha=(shapeVer===3);
  const b=new Bits(body,0);
  const sid=b.u16();
  const bounds=b.rect();
  let fills=parseFillarray(b,hasAlpha,shapeVer);
  let lines=parseLinearray(b,hasAlpha,shapeVer);
  let nfb=b.ub(4), nlb=b.ub(4);
  const allFills=fills.slice();
  let fillOffset=0;
  const allLines=lines.slice();
  let lineOffset=0;
  let x=0,y=0;
  let fs0=0,fs1=0,ls=0;
  let layer=0;
  const edges=[];
  function emit(kind,pts,sx,sy,ex,ey){
    // Remap local fill/line indices to global 1-based indices (0 stays 0).
    const G0=fs0>0?(fs0+fillOffset):0;
    const G1=fs1>0?(fs1+fillOffset):0;
    const GL=ls>0?(ls+lineOffset):0;
    edges.push({fs0:G0,fs1:G1,ls:GL,kind:kind,pts:pts,start:[sx,sy],end:[ex,ey],layer:layer});
  }
  for(;;){
    const typeflag=b.ub(1);
    if(typeflag===0){
      const flags=b.ub(5);
      if(flags===0) break;
      if(flags&0x01){ const mb=b.ub(5); x=b.sb(mb); y=b.sb(mb); }
      if(flags&0x02) fs0=b.ub(nfb);
      if(flags&0x04) fs1=b.ub(nfb);
      if(flags&0x08) ls=b.ub(nlb);
      if(flags&0x10){
        b.align();
        fills=parseFillarray(b,hasAlpha,shapeVer);
        lines=parseLinearray(b,hasAlpha,shapeVer);
        nfb=b.ub(4); nlb=b.ub(4);
        fillOffset=allFills.length;
        for(const f of fills) allFills.push(f);
        lineOffset=allLines.length;
        for(const l of lines) allLines.push(l);
        layer++;
        fs0=fs1=ls=0;
      }
    } else {
      const straight=b.ub(1);
      const nbits=b.ub(4)+2;
      if(straight){
        const general=b.ub(1);
        let dx,dy;
        if(general){ dx=b.sb(nbits); dy=b.sb(nbits); }
        else{
          const vert=b.ub(1);
          if(vert){ dx=0; dy=b.sb(nbits); }
          else { dx=b.sb(nbits); dy=0; }
        }
        const sx=x, sy=y; x+=dx; y+=dy;
        emit('L',[x,y],sx,sy,x,y);
      } else {
        const cdx=b.sb(nbits), cdy=b.sb(nbits);
        const adx=b.sb(nbits), ady=b.sb(nbits);
        const sx=x, sy=y;
        const cx=x+cdx, cy=y+cdy;
        x=cx+adx; y=cy+ady;
        emit('Q',[cx,cy,x,y],sx,sy,x,y);
      }
    }
  }
  return {id:sid,bounds:bounds,fills:allFills,lines:allLines,edges:edges};
}

function ptKey(pt){ return pt[0]+','+pt[1]; }

function dirEdge(e,reverse){
  if(!reverse) return {start:e.start,end:e.end,kind:e.kind,pts:e.pts};
  if(e.kind==='L') return {start:e.end,end:e.start,kind:'L',pts:[e.start[0],e.start[1]]};
  const cx=e.pts[0], cy=e.pts[1];
  return {start:e.end,end:e.start,kind:'Q',pts:[cx,cy,e.start[0],e.start[1]]};
}

function appendCmd(cmds,e){
  if(e.kind==='L') cmds.push(['L',e.end[0],e.end[1]]);
  else cmds.push(['Q',e.pts[0],e.pts[1],e.end[0],e.end[1]]);
}

function chainEdges(elist){
  const remaining=elist.slice();
  const used=new Array(remaining.length).fill(false);
  const startmap=new Map();
  for(let i=0;i<remaining.length;i++){
    const k=ptKey(remaining[i].start);
    if(!startmap.has(k)) startmap.set(k,[]);
    startmap.get(k).push(i);
  }
  const subpaths=[];
  for(let i=0;i<remaining.length;i++){
    if(used[i]) continue;
    const cmds=[['M',remaining[i].start[0],remaining[i].start[1]]];
    let cur=remaining[i]; used[i]=true;
    appendCmd(cmds,cur);
    let endpt=cur.end;
    let guard=0;
    while(ptKey(endpt)!==ptKey([cmds[0][1],cmds[0][2]]) && guard<100000){
      guard++;
      const nxts=startmap.get(ptKey(endpt))||[];
      let nxt=null;
      for(const j of nxts){ if(!used[j]){ nxt=j; break; } }
      if(nxt===null) break;
      used[nxt]=true;
      cur=remaining[nxt];
      appendCmd(cmds,cur);
      endpt=cur.end;
    }
    subpaths.push(cmds);
  }
  return subpaths;
}

function stitchFills(shape){
  const fills=shape.fills;
  const byfill=new Map();
  for(const e of shape.edges){
    if(e.fs1>0){
      const k=e.fs1;
      if(!byfill.has(k)) byfill.set(k,[]);
      byfill.get(k).push(dirEdge(e,false));
    }
    if(e.fs0>0){
      const k=e.fs0;
      if(!byfill.has(k)) byfill.set(k,[]);
      byfill.get(k).push(dirEdge(e,true));
    }
  }
  const result=[];
  for(const [fidx,elist] of byfill){
    result.push({
      idx:fidx,
      style:(fidx-1<fills.length)?fills[fidx-1]:{kind:'solid',color:'#000'},
      subpaths:chainEdges(elist)
    });
  }
  return result;
}

function stitchStrokes(shape){
  const lines=shape.lines;
  const byline=new Map();
  for(const e of shape.edges){
    if(e.ls>0){
      const k=e.ls;
      if(!byline.has(k)) byline.set(k,[]);
      byline.get(k).push(e);
    }
  }
  const result=[];
  for(const [lidx,elist] of byline){
    const subpaths=[];
    let cmds=null, lastend=null;
    for(const e of elist){
      if(lastend===null || ptKey(e.start)!==ptKey(lastend)){
        if(cmds) subpaths.push(cmds);
        cmds=[['M',e.start[0],e.start[1]]];
      }
      appendCmd(cmds,e);
      lastend=e.end;
    }
    if(cmds) subpaths.push(cmds);
    const ls=(lidx-1<lines.length)?lines[lidx-1]:{width:20,color:'#000'};
    result.push({idx:lidx,style:ls,subpaths:subpaths});
  }
  return result;
}

// ---------- morph ----------
function readEdges(b,nfb,nlb){
  let x=0,y=0,fs0=0,fs1=0,ls=0;
  const edges=[];
  function emit(kind,pts,sx,sy,ex,ey){
    edges.push({fs0:fs0,fs1:fs1,ls:ls,kind:kind,pts:pts,start:[sx,sy],end:[ex,ey]});
  }
  for(;;){
    const typeflag=b.ub(1);
    if(typeflag===0){
      const flags=b.ub(5);
      if(flags===0) break;
      if(flags&0x01){ const mb=b.ub(5); x=b.sb(mb); y=b.sb(mb); }
      if(flags&0x02) fs0=b.ub(nfb);
      if(flags&0x04) fs1=b.ub(nfb);
      if(flags&0x08) ls=b.ub(nlb);
      if(flags&0x10) throw new Error('StateNewStyles inside morph shape');
    } else {
      const straight=b.ub(1);
      const nbits=b.ub(4)+2;
      if(straight){
        const general=b.ub(1);
        let dx,dy;
        if(general){ dx=b.sb(nbits); dy=b.sb(nbits); }
        else{
          const vert=b.ub(1);
          if(vert){ dx=0; dy=b.sb(nbits); }
          else { dx=b.sb(nbits); dy=0; }
        }
        const sx=x, sy=y; x+=dx; y+=dy;
        emit('L',[x,y],sx,sy,x,y);
      } else {
        const cdx=b.sb(nbits), cdy=b.sb(nbits);
        const adx=b.sb(nbits), ady=b.sb(nbits);
        const sx=x, sy=y;
        const cx=x+cdx, cy=y+cdy;
        x=cx+adx; y=cy+ady;
        emit('Q',[cx,cy,x,y],sx,sy,x,y);
      }
    }
  }
  return edges;
}

function parseMorphFillstyle(b){
  const t=b.u8();
  const fs={type:t};
  if(t===0x00){
    fs.kind='solid'; fs.color=rgbaOf(b); fs.color2=rgbaOf(b);
  }
  else if(t===0x10||t===0x12||t===0x13){
    fs.matrix=b.matrix(); fs.matrix2=b.matrix();
    b.align();
    const info=b.u8();
    const n=info&0x0f;
    const stops=[];
    for(let i=0;i<n;i++){
      const r1=b.u8(); const c1=rgbaOf(b);
      const r2=b.u8(); const c2=rgbaOf(b);
      stops.push([r1/255.0,c1,r2/255.0,c2]);
    }
    fs.stops=stops;
    fs.kind=(t===0x10)?'linear':'radial';
    if(t===0x13){ fs.focal=b.sb(16)/256.0; fs.focal2=b.sb(16)/256.0; }
  }
  else if(t===0x40||t===0x41||t===0x42||t===0x43){
    fs.kind='bitmap'; fs.bitmapId=b.u16(); fs.matrix=b.matrix(); fs.matrix2=b.matrix();
  }
  else fs.kind='unknown';
  return fs;
}

function splitMfill(fs){
  const k=fs.kind;
  if(k==='solid') return [{kind:'solid',color:fs.color},{kind:'solid',color:fs.color2}];
  if(k==='linear'||k==='radial'){
    const s={kind:k,matrix:fs.matrix,stops:fs.stops.map(p=>[p[0],p[1]])};
    const e={kind:k,matrix:fs.matrix2,stops:fs.stops.map(p=>[p[2],p[3]])};
    return [s,e];
  }
  if(k==='bitmap'){
    return [
      {kind:'bitmap',bitmapId:fs.bitmapId,matrix:fs.matrix,color:'#888888'},
      {kind:'bitmap',bitmapId:fs.bitmapId,matrix:fs.matrix2,color:'#888888'}
    ];
  }
  return [{kind:'unknown',color:'#000000'},{kind:'unknown',color:'#000000'}];
}

function readEdgesEnd(b){
  let x=0,y=0;
  const edges=[];
  for(;;){
    const typeflag=b.ub(1);
    if(typeflag===0){
      const flags=b.ub(5);
      if(flags===0) break;
      if(flags&0x01){ const mb=b.ub(5); x=b.sb(mb); y=b.sb(mb); }
    } else {
      const straight=b.ub(1);
      const nbits=b.ub(4)+2;
      let dx,dy;
      if(straight){
        const general=b.ub(1);
        if(general){ dx=b.sb(nbits); dy=b.sb(nbits); }
        else{
          const vert=b.ub(1);
          if(vert){ dx=0; dy=b.sb(nbits); }
          else { dx=b.sb(nbits); dy=0; }
        }
        const sx=x, sy=y; x+=dx; y+=dy;
        edges.push({fs0:0,fs1:0,ls:0,kind:'L',pts:[x,y],start:[sx,sy],end:[x,y]});
      } else {
        const cdx=b.sb(nbits), cdy=b.sb(nbits);
        const adx=b.sb(nbits), ady=b.sb(nbits);
        const sx=x, sy=y;
        const cx=x+cdx, cy=y+cdy;
        x=cx+adx; y=cy+ady;
        edges.push({fs0:0,fs1:0,ls:0,kind:'Q',pts:[cx,cy,x,y],start:[sx,sy],end:[x,y]});
      }
    }
  }
  return edges;
}

function parseMorph(body){
  const b=new Bits(body,0);
  const sid=b.u16();
  const sBounds=b.rect(), eBounds=b.rect();
  b.u32();   // offset of EndEdges (position is all that matters)
  function fillarr(){
    let n=b.u8();
    if(n===0xff) n=b.u16();
    const out=[];
    for(let i=0;i<n;i++) out.push(parseMorphFillstyle(b));
    return out;
  }
  function linearr(){
    let n=b.u8();
    if(n===0xff) n=b.u16();
    const arr=[];
    for(let i=0;i<n;i++){
      const w1=b.u16(), w2=b.u16();
      const c1=rgbaOf(b), c2=rgbaOf(b);
      arr.push([{width:w1,color:c1},{width:w2,color:c2}]);
    }
    return arr;
  }
  const sfills=fillarr();
  const slines=linearr();
  const nfb=b.ub(4), nlb=b.ub(4);
  const sEdges=readEdges(b,nfb,nlb);
  for(let i=0;i<8;i++) b.ub(1);
  b.align();
  const eEdges=readEdgesEnd(b);
  const sFills=[], eFills=[];
  for(const fs of sfills){
    const se=splitMfill(fs);
    sFills.push(se[0]); eFills.push(se[1]);
  }
  const sLines=slines.map(p=>p[0]), eLines=slines.map(p=>p[1]);
  function side(bounds,fills,lines,edges){ return {id:sid,bounds:bounds,fills:fills,lines:lines,edges:edges}; }
  const sSide=side(sBounds,sFills,sLines,sEdges);
  const eSide=side(eBounds,eFills,eLines,eEdges);
  for(let i=0;i<eSide.edges.length;i++){
    if(i<sSide.edges.length){
      eSide.edges[i].fs0=sSide.edges[i].fs0;
      eSide.edges[i].fs1=sSide.edges[i].fs1;
      eSide.edges[i].ls=sSide.edges[i].ls;
    }
  }
  return {id:sid,morph:true,start:sSide,end:eSide};
}

// ---------- extract ----------
function dedupeDraw(draw){
  const seen=new Set();
  const out=[];
  for(const d of draw){
    const k=d.t+':'+d.i;
    if(seen.has(k)) continue;
    seen.add(k); out.push(d);
  }
  return out;
}

function interleaveDraw(sh,fillIdxMap,strokeIdxMap){
  const draw=[];
  let lastFs0=0,lastFs1=0,lastLs=0;
  for(const e of sh.edges){
    const fs0=e.fs0||0, fs1=e.fs1||0, ls=e.ls||0;
    if(fs0!==lastFs0||fs1!==lastFs1||ls!==lastLs){
      if(fs0!==lastFs0||fs1!==lastFs1){
        if(fs1>0 && fillIdxMap.has(fs1)) draw.push({t:'f',i:fillIdxMap.get(fs1)});
        if(fs0>0 && fillIdxMap.has(fs0) && fs0!==fs1) draw.push({t:'f',i:fillIdxMap.get(fs0)});
      }
      if(ls!==lastLs){
        if(ls>0 && strokeIdxMap.has(ls)) draw.push({t:'s',i:strokeIdxMap.get(ls)});
      }
      lastFs0=fs0; lastFs1=fs1; lastLs=ls;
    }
  }
  return dedupeDraw(draw);
}

function fillEntry(st,subpaths){
  const e={kind:st.kind||'solid',subpaths:subpaths};
  if((st.kind||'solid')==='solid') e.color=st.color||'#000000';
  else if(st.kind==='linear'||st.kind==='radial'){ e.stops=st.stops||[]; e.matrix=st.matrix; }
  else if(st.kind==='bitmap'){ e.bitmapId=st.bitmapId; e.matrix=st.matrix; e.color='#888888'; }
  return e;
}

function convShape(sh){
  const stitchF=stitchFills(sh);
  const fills=stitchF.map(f=>fillEntry(f.style,f.subpaths));
  const stitchS=stitchStrokes(sh);
  const strokes=stitchS.map(s=>({width:s.style.width,color:s.style.color,subpaths:s.subpaths}));
  const draw=[];
  if(fills.length||strokes.length){
    const fillIdxMap=new Map(), strokeIdxMap=new Map();
    stitchF.forEach((f,i)=>fillIdxMap.set(f.idx,i));
    stitchS.forEach((s,i)=>strokeIdxMap.set(s.idx,i));
    const layers=new Set(sh.edges.map(e=>e.layer||0));
    const useInterleave=(DRAW_MODE==='tag2stream'&&sh.tag===2)||
                        (DRAW_MODE==='singlestream'&&layers.size===1&&layers.has(0));
    if(useInterleave){
      const d=interleaveDraw(sh,fillIdxMap,strokeIdxMap);
      for(const x of d) draw.push(x);
    } else {
      const layerFills=new Map(), layerStrokes=new Map();
      for(const e of sh.edges){
        const ly=e.layer||0;
        if(!layerFills.has(ly)) layerFills.set(ly,new Set());
        if(!layerStrokes.has(ly)) layerStrokes.set(ly,new Set());
        if((e.fs0||0)>0) layerFills.get(ly).add(e.fs0);
        if((e.fs1||0)>0) layerFills.get(ly).add(e.fs1);
        if((e.ls||0)>0) layerStrokes.get(ly).add(e.ls);
      }
      const lys=[...new Set([...layerFills.keys(),...layerStrokes.keys()])].sort((a,b)=>a-b);
      for(const ly of lys){
        const fidxs=[...(layerFills.get(ly)||[])].sort((a,b)=>a-b);
        for(const fidx of fidxs) if(fillIdxMap.has(fidx)) draw.push({t:'f',i:fillIdxMap.get(fidx)});
        const lidxs=[...(layerStrokes.get(ly)||[])].sort((a,b)=>a-b);
        for(const lidx of lidxs) if(strokeIdxMap.has(lidx)) draw.push({t:'s',i:strokeIdxMap.get(lidx)});
      }
    }
    if(!draw.length){
      for(let i=0;i<fills.length;i++) draw.push({t:'f',i:i});
      for(let i=0;i<strokes.length;i++) draw.push({t:'s',i:i});
    }
  }
  return {id:sh.id,bounds:sh.bounds,fills:fills,strokes:strokes,draw:draw};
}

function convSide(sh){
  const fills=stitchFills(sh).slice().sort((a,b)=>(a.idx||0)-(b.idx||0)).map(f=>fillEntry(f.style,f.subpaths));
  const strokes=stitchStrokes(sh).slice().sort((a,b)=>(a.idx||0)-(b.idx||0))
    .map(s=>({width:s.style.width,color:s.style.color,subpaths:s.subpaths}));
  const draw=[];
  for(let i=0;i<fills.length;i++) draw.push({t:'f',i:i});
  for(let i=0;i<strokes.length;i++) draw.push({t:'s',i:i});
  return {bounds:sh.bounds,fills:fills,strokes:strokes,draw:draw};
}

function convMorph(m){
  return {id:m.id,morph:true,start:convSide(m.start),end:convSide(m.end)};
}

function parseMatrix(b){
  b.align();
  const m=[1.0,0.0,0.0,1.0,0,0];
  if(b.ub(1)){ const nb=b.ub(5); m[0]=b.sb(nb)/65536.0; m[3]=b.sb(nb)/65536.0; }
  if(b.ub(1)){ const nb=b.ub(5); m[1]=b.sb(nb)/65536.0; m[2]=b.sb(nb)/65536.0; }
  const nb=b.ub(5); m[4]=b.sb(nb); m[5]=b.sb(nb);
  b.align();
  return m;
}

function parseCxform(b,alpha){
  b.align();
  const hasAdd=b.ub(1), hasMul=b.ub(1), nb=b.ub(4);
  const mul=[256,256,256,256], add=[0,0,0,0];
  if(hasMul){
    mul[0]=b.sb(nb); mul[1]=b.sb(nb); mul[2]=b.sb(nb);
    if(alpha) mul[3]=b.sb(nb);
  }
  if(hasAdd){
    add[0]=b.sb(nb); add[1]=b.sb(nb); add[2]=b.sb(nb);
    if(alpha) add[3]=b.sb(nb);
  }
  b.align();
  return {mul:mul,add:add};
}

function nulIndex(d,from){
  for(let i=from;i<d.length;i++) if(d[i]===0) return i;
  return -1;
}

function parsePlace2(tb){
  const b=new Bits(tb,0);
  const flags=b.u8(), depth=b.u16();
  const d={depth:depth};
  if(flags&0x01) d.move=true;
  if(flags&0x02) d.id=b.u16();
  if(flags&0x04) d.matrix=parseMatrix(b);
  if(flags&0x08) d.cxform=parseCxform(b,true);
  if(flags&0x10) d.ratio=b.u16();
  if(flags&0x20){
    const s=b.p;
    const end=nulIndex(tb,s);
    if(end<0) throw new Error('unterminated name');
    d.name=dec(tb.subarray(s,end));
    b.p=end+1;
  }
  if(flags&0x40) d.clipDepth=b.u16();
  return d;
}

function parseEdittext(tb){
  const b=new Bits(tb,0);
  const cid=b.u16(), bounds=b.rect();
  const flags=b.u16();
  const d={id:cid,bounds:bounds};
  const hasText=flags&0x0080, hasColor=flags&0x0004, hasMaxLen=flags&0x0002;
  const hasFont=flags&0x0001, hasLayout=flags&0x2000;
  d.wordwrap=!!(flags&0x0040); d.multiline=!!(flags&0x0020);
  d.password=!!(flags&0x0010); d.readonly=!!(flags&0x0008);
  d.border=!!(flags&0x0800);
  if(hasFont){ d.font=b.u16(); d.height=b.u16(); }
  if(hasColor) d.color=rgba(b.u8(),b.u8(),b.u8(),b.u8());
  if(hasMaxLen) d.maxlen=b.u16();
  if(hasLayout){
    d.align=b.u8();
    d.leftmargin=b.u16(); d.rightmargin=b.u16(); d.indent=b.u16();
    d.leading=i16(tb,b.p); b.p+=2;
  }
  let s=b.p, end=nulIndex(tb,s);
  if(end<0) throw new Error('unterminated var');
  d.var=dec(tb.subarray(s,end)); b.p=end+1;
  if(hasText){
    s=b.p; end=nulIndex(tb,s);
    if(end<0) throw new Error('unterminated text');
    d.text=dec(tb.subarray(s,end));
  }
  return d;
}

function parseFont(code,tb){
  try{
    let fid, nm;
    if(code===48||code===75){
      fid=u16(tb,0);
      nm=tb.subarray(5,5+tb[4]);
    } else if(code===73){
      fid=u16(tb,0); nm=tb.subarray(4);
    } else if(code===13){
      fid=tb[0]; nm=tb.subarray(2);
    } else if(code===88){
      fid=u16(tb,0); nm=tb.subarray(2);
    } else return null;
    const z=nulIndex(nm,0);
    if(z>0) nm=nm.subarray(0,z);
    if(!nm.length) return null;
    return [fid, dec(nm).trimEnd()];
  }catch(e){ return null; }
}

function iterInner(body){
  const out=[];
  let p=0;
  const n=body.length;
  while(p<n){
    if(p+2>n) break;
    const th=u16(body,p); p+=2;
    const code=th>>6;
    let ln=th&0x3f;
    if(ln===0x3f){ ln=u32(body,p); p+=4; }
    out.push([code, TAGS[code]||('U'+code), body.subarray(p,p+ln)]);
    p+=ln;
    if(code===0) break;
  }
  return out;
}

function emitActions(code){
  const ops=[];
  // pass 1: instruction end addresses (for jump targets)
  let p=0;
  const seq=[];
  while(p<code.length){
    const a=p;
    const op=code[p]; p++;
    if(op>=0x80){
      const ln=u16(code,p); p+=2; p+=ln;
    }
    seq.push([a,p]);
    if(op===0x00) break;
  }
  const endOf=new Map(seq);
  for(const [addr,name,arg] of disasm(code)){
    if(name==='Push'){
      const vals=[];
      for(const [t,x] of arg){
        if(t==='str') vals.push(['s',x]);
        else if(t==='float'||t==='double'||t==='int') vals.push(['n',x]);
        else if(t==='bool') vals.push(['b',x]);
        else if(t==='null') vals.push(['null']);
        else if(t==='undef') vals.push(['undef']);
        else if(t==='reg') vals.push(['r',x]);
        else vals.push(['s',String(x)]);
      }
      ops.push(['push',vals,addr]);
    }
    else if(name==='Jump'||name==='If'){
      ops.push([name.toLowerCase(), endOf.get(addr)+arg, addr]);
    }
    else if(name==='GotoFrame') ops.push(['gotoframe',arg,addr]);
    else if(name==='GoToLabel') ops.push(['gotolabel',arg,addr]);
    else if(name==='GotoFrame2') ops.push(['gotoframe2',arg,addr]);
    else if(name==='SetTarget') ops.push(['settarget',arg,addr]);
    else if(name==='GetURL') ops.push(['geturl',arg[0],arg[1],addr]);
    else if(name==='WaitForFrame') ops.push(['waitforframe',arg[0],arg[1],addr]);
    else ops.push([name.toLowerCase(),addr]);
  }
  return ops;
}

function buildFrames(taglist,place2,edit2){
  const frames=[];
  let cur={label:null,place:[],remove:[],edittext:[],actions:[]};
  function fresh(){ return {label:null,place:[],remove:[],edittext:[],actions:[]}; }
  for(const [code,name,tb] of taglist){
    if(name==='FrameLabel'){
      const z=nulIndex(tb,0);
      cur.label=dec(tb.subarray(0,z<0?tb.length:z));
    }
    else if(name==='ShowFrame'){ frames.push(cur); cur=fresh(); }
    else if(name==='PlaceObject2'){
      try{ cur.place.push(place2(tb)); }
      catch(e){ cur.place.push({err:String(e.message||e)}); }
    }
    else if(name==='RemoveObject2') cur.remove.push(u16(tb,0));
    else if(name==='DoAction'){ for(const a of emitActions(tb)) cur.actions.push(a); }
    else if(name==='StartSound'){
      const sid=u16(tb,0);
      const fl=(tb.length>2)?tb[2]:0;
      let off=3;
      if(fl&0x01) off+=4;
      if(fl&0x02) off+=4;
      let loop=0;
      if((fl&0x04) && off+2<=tb.length) loop=u16(tb,off);
      if(!cur.sounds) cur.sounds=[];
      cur.sounds.push([sid,loop,(fl>>5)&1,(fl>>4)&1]);
    }
    else if(name==='DefineEditText'){
      try{ cur.edittext.push(edit2(tb)); }
      catch(e){ cur.edittext.push({err:String(e.message||e)}); }
    }
  }
  if(cur.place.length||cur.actions.length||cur.label||cur.remove.length) frames.push(cur);
  return frames;
}

function parseButton2(tb){
  const bid=u16(tb,0);
  const flags=tb[2];
  const actionOffset=u16(tb,3);
  void flags;
  let p=5;
  const records=[];
  while(p<tb.length && tb[p]!==0){
    const b=new Bits(tb,p);
    const st=b.u8();
    const cid=b.u16(), depth=b.u16();
    const mat=parseMatrix(b);
    const cx=parseCxform(b,true);
    p=b.p;
    const rec={states:st,id:cid,depth:depth,matrix:mat};
    const mul=cx.mul, add=cx.add;
    if(mul[0]!==256||mul[1]!==256||mul[2]!==256||mul[3]!==256||
       add[0]!==0||add[1]!==0||add[2]!==0||add[3]!==0){
      rec.cxform=cx;
    }
    records.push(rec);
  }
  p+=1;
  const conds=[];
  if(actionOffset!==0){
    let cp=p;
    while(cp && cp<tb.length){
      const size=u16(tb,cp);
      const condflags=u16(tb,cp+2);
      const keypress=(condflags>>9)&0x7f;
      const body=tb.subarray(cp+4, size?(cp+size):tb.length);
      conds.push({flags:condflags,keyPress:keypress,actions:emitActions(body)});
      if(size===0) break;
      cp+=size;
    }
  }
  return {id:bid,records:records,conds:conds};
}

async function decodeLossless(body, code){
  const cid=u16(body,0);
  const fmt=body[2];
  const w=u16(body,3), h=u16(body,5);
  let p=7;
  let n=0;
  if(fmt===3||fmt===4){ n=body[p]+1; p++; }
  const raw=await inflate(body.subarray(p));
  if(fmt===3){
    // Same candidate walk as build/extract.py decode_lossless (empirical:
    // palette entry width 3/4, rows padded to a 4-byte stride or not; tried
    // longest-shot-first per tag code, first exact length wins). uma-car.swf
    // stores fmt3 images as 3-byte RGB palettes with padded rows, which the
    // old two-check version rejected -> only 3 of 21 bitmaps survived.
    const stride=(w+3)&~3;
    const cands=(code===20)?[[3,true],[4,false],[4,true],[3,false]]
                           :[[4,false],[3,true],[4,true],[3,false]];
    for(const [palb,pad] of cands){
      const st=pad?stride:w;
      if(raw.length!==n*palb+st*h) continue;
      const pal=raw.subarray(0,n*palb);
      const rows=raw.subarray(n*palb);
      const lut=new Uint8Array(256*4);   // slots past n stay transparent
      for(let i=0;i<n;i++){
        const e=i*palb;
        if(palb===4){ lut[i*4]=pal[e]; lut[i*4+1]=pal[e+1]; lut[i*4+2]=pal[e+2]; lut[i*4+3]=pal[e+3]; }
        else { lut[i*4]=pal[e]; lut[i*4+1]=pal[e+1]; lut[i*4+2]=pal[e+2]; lut[i*4+3]=255; }
      }
      const out=new Uint8Array(w*h*4);
      for(let y=0;y<h;y++){
        const base=y*st;
        for(let x=0;x<w;x++){
          const v=rows[base+x]*4, o=(y*w+x)*4;
          out[o]=lut[v]; out[o+1]=lut[v+1]; out[o+2]=lut[v+2]; out[o+3]=lut[v+3];
        }
      }
      return [cid,w,h,out];
    }
    if(raw.length===w*h*4) return [cid,w,h,raw];   // 32-bit rows
    throw new Error('lossless fmt 3 ('+raw.length+' bytes)');
  }
  if(fmt===4 && raw.length===n*3+w*h){
    const pal=raw.subarray(0,n*3);
    const rows=raw.subarray(n*3);
    const out=new Uint8Array(w*h*4);
    for(let i=0;i<w*h;i++){
      const e=rows[i]*3;
      out[i*4]=pal[e]; out[i*4+1]=pal[e+1]; out[i*4+2]=pal[e+2]; out[i*4+3]=255;
    }
    return [cid,w,h,out];
  }
  throw new Error('lossless fmt '+fmt+' ('+raw.length+' bytes)');
}

// ---------- entry point ----------
async function extract(arrayBuffer){
  const swf=await parseSwf(new Uint8Array(arrayBuffer));
  const data={
    version:swf.version, fps:swf.frate,
    dims:[Math.round(swf.rect[1]/20), Math.round(swf.rect[3]/20)],
    shapes:{}, sprites:{}, buttons:{}, edittexts:{}, fonts:{},
    frames:[], bg:'#000000'
  };
  for(const t of swf.tags){
    if(t.name==='SetBackgroundColor')
      data.bg='#'+hex2(t.body[0])+hex2(t.body[1])+hex2(t.body[2]);
  }

  const assets=new Map();          // filename -> bytes
  const bitmaps={}, sounds={};
  for(const t of swf.tags){
    if(VER[t.code]!==undefined){
      const sh=parseShape(t.body,VER[t.code]);
      sh.tag=t.code;
      data.shapes[sh.id]=convShape(sh);
    }
    else if(t.code===46){
      const mo=parseMorph(t.body);
      data.shapes[mo.id]=convMorph(mo);
    }
    else if(t.code===20||t.code===36){
      try{
        const r=await decodeLossless(t.body, t.code);
        const cid=r[0], w=r[1], h=r[2], pix=r[3];
        const fn='bitmap_'+cid+'.png';
        assets.set(fn, await encodePng(w,h,pix));
        bitmaps[String(cid)]={file:fn,w:w,h:h};
      }catch(e){ /* Python prints and skips */ }
    }
    else if(t.code===14){
      const sid=u16(t.body,0);
      const hdr=t.body[2];
      const fmt=hdr>>4;
      const samples=u32(t.body,3);
      const payload=t.body.subarray(7);
      const fn='sound_'+sid+'.bin';
      assets.set(fn, payload.slice());
      sounds[String(sid)]={file:fn,fmt:fmt,samples:samples,size:payload.length};
    }
  }

  function collectEt(tags){
    for(const [code,name,tb] of tags){
      if(name==='DefineEditText'){
        try{ const et=parseEdittext(tb); data.edittexts[et.id]=et; }catch(e){}
      }
      if(code===48||code===75||code===13||code===73||code===88){
        const f=parseFont(code,tb);
        if(f && !data.fonts[String(f[0])]) data.fonts[String(f[0])]=f[1];
      }
      if(name==='DefineSprite') collectEt(iterInner(tb.subarray(4)));
    }
  }
  collectEt(swf.tags.map(t=>[t.code,t.name,t.body]));

  for(const t of swf.tags){
    if(t.name==='DefineSprite'){
      const sid=u16(t.body,0);
      const inner=iterInner(t.body.subarray(4));
      data.sprites[sid]={frames:buildFrames(inner,parsePlace2,parseEdittext)};
    }
  }

  for(const t of swf.tags){
    if(t.name==='DefineButton2'){
      const b=parseButton2(t.body);
      data.buttons[b.id]=b;
    }
  }

  data.frames=buildFrames(swf.tags.map(t=>[t.code,t.name,t.body]),parsePlace2,parseEdittext);

  if(Object.keys(bitmaps).length) data.bitmaps=bitmaps;
  if(Object.keys(sounds).length) data.sounds=sounds;

  return {
    data:data,
    assets:assets,
    stats:{
      shapes:Object.keys(data.shapes).length,
      sprites:Object.keys(data.sprites).length,
      buttons:Object.keys(data.buttons).length,
      frames:data.frames.length,
      bitmaps:Object.keys(bitmaps).length,
      sounds:Object.keys(sounds).length
    }
  };
}

// ---------- zip (converted-data download) ----------
function dosDateTime(d){
  const year=Math.max(1980, d.getFullYear());
  return [
    ((year-1980)<<9)|((d.getMonth()+1)<<5)|d.getDate(),
    (d.getHours()<<11)|(d.getMinutes()<<5)|(d.getSeconds()>>1)
  ];
}

// entries: [{name:string, bytes:Uint8Array}] -> Uint8Array zip archive
async function buildZip(entries){
  const locals=[], centrals=[];
  let offset=0;
  const dt=dosDateTime(new Date());
  for(const e of entries){
    const nameBytes=bytesOf(e.name);
    const crc=crc32(e.bytes);
    let comp=await deflateRaw(e.bytes);
    let method=8;
    if(comp.length>=e.bytes.length){ comp=e.bytes; method=0; }

    const lh=new Uint8Array(30+nameBytes.length);
    const lv=new DataView(lh.buffer);
    lv.setUint32(0,0x04034b50,true);
    lv.setUint16(4,20,true);
    lv.setUint16(6,0x0800,true);      // names are UTF-8
    lv.setUint16(8,method,true);
    lv.setUint16(10,dt[1],true);
    lv.setUint16(12,dt[0],true);
    lv.setUint32(14,crc,true);
    lv.setUint32(18,comp.length,true);
    lv.setUint32(22,e.bytes.length,true);
    lv.setUint16(26,nameBytes.length,true);
    lv.setUint16(28,0,true);
    lh.set(nameBytes,30);
    locals.push(lh,comp);

    const ch=new Uint8Array(46+nameBytes.length);
    const cv=new DataView(ch.buffer);
    cv.setUint32(0,0x02014b50,true);
    cv.setUint16(4,20,true);
    cv.setUint16(6,20,true);
    cv.setUint16(8,0x0800,true);
    cv.setUint16(10,method,true);
    cv.setUint16(12,dt[1],true);
    cv.setUint16(14,dt[0],true);
    cv.setUint32(16,crc,true);
    cv.setUint32(20,comp.length,true);
    cv.setUint32(24,e.bytes.length,true);
    cv.setUint16(28,nameBytes.length,true);
    cv.setUint16(30,0,true);
    cv.setUint16(32,0,true);
    cv.setUint16(34,0,true);
    cv.setUint16(36,0,true);
    cv.setUint32(38,0,true);
    cv.setUint32(42,offset,true);
    ch.set(nameBytes,46);
    centrals.push(ch);

    offset += lh.length + comp.length;
  }
  const cd=concat.apply(null,centrals);
  const eocd=new Uint8Array(22);
  const ev=new DataView(eocd.buffer);
  ev.setUint32(0,0x06054b50,true);
  ev.setUint16(4,0,true);
  ev.setUint16(6,0,true);
  ev.setUint16(8,entries.length,true);
  ev.setUint16(10,entries.length,true);
  ev.setUint32(12,cd.length,true);
  ev.setUint32(16,offset,true);
  ev.setUint16(20,0,true);
  return concat.apply(null, locals.concat([cd,eocd]));
}

global.SWFExtract={
  extract:extract,
  buildZip:buildZip,
  encodePng:encodePng,
  deflate:deflate,
  deflateRaw:deflateRaw,
  crc32:crc32,
  concat:concat,
  TAGS:TAGS,
  ACTIONS:ACTIONS
};
})(window);
