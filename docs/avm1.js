// AVM1 (Flash 4 / Flash Lite 1.1) interpreter operating on a Clip's timeline.
"use strict";

// CP932 (Shift-JIS) byte length for a single character.
// ASCII (U+0000-U+007F) = 1 byte, half-width katakana (U+FF61-U+FF9F) = 1 byte, else 2 bytes.
function cp932ByteLen(ch){
  const c=ch.codePointAt(0);
  if(c<=0x7F) return 1;
  if(c>=0xFF61&&c<=0xFF9F) return 1;
  return 2;
}

// CP932 byte length of a string.
function cp932Len(s){
  let len=0;
  for(let i=0;i<s.length;){
    const cp=s.codePointAt(i);
    const ch=String.fromCodePoint(cp);
    len+=cp932ByteLen(ch);
    i+=ch.length;
  }
  return len;
}

// Extract `count` CP932 bytes starting at 1-based byte position `start`.
function cp932Extract(s,start,count){
  if (!(count>0)) return '';
  let bytePos=0, result='', bytesCollected=0;
  for(let i=0;i<s.length;){
    const cp=s.codePointAt(i);
    const ch=String.fromCodePoint(cp);
    const bl=cp932ByteLen(ch);
    if(bytePos>=start-1){
      if(bytesCollected+bl>count&&bytesCollected>0) break;
      result+=ch;
      bytesCollected+=bl;
      if(bytesCollected>=count) break;
    }
    bytePos+=bl;
    i+=ch.length;
  }
  return result;
}

class AVM1 {
  constructor(player, clip){
    this.player=player;
    this.clip=clip;       // "this" timeline
    this.target=clip;     // current tellTarget destination
    this.stack=[];
    this.depth=0;
  }
  push(v){ this.stack.push(v); }
  pop(){ return this.stack.length? this.stack.pop() : ''; }

  run(ops, callDepth){
    callDepth = callDepth||0;
    if (callDepth>32) return;
    // build addr->index map for jumps
    const idxByAddr={};
    for (let i=0;i<ops.length;i++){ idxByAddr[ops[i][ops[i].length-1]]=i; }
    let i=0, guard=0;
    while (i<ops.length){
      if (++guard>200000){ console.warn('AVM1 guard trip'); break; }
      const op=ops[i];
      const name=op[0];
      let jumpTo=null;
      switch(name){
        case 'push': {
          for (const v of op[1]){
            if (v[0]==='s') this.push(v[1]);
            else if (v[0]==='n') this.push(v[1]);
            else if (v[0]==='b') this.push(v[1]?1:0);
            else if (v[0]==='null') this.push('');
            else if (v[0]==='undef') this.push('');
            else this.push('');
          }
          break; }
        case 'add': { const b=toNum(this.pop()),a=toNum(this.pop()); this.push(a+b); break; }
        case 'subtract': { const b=toNum(this.pop()),a=toNum(this.pop()); this.push(a-b); break; }
        case 'multiply': { const b=toNum(this.pop()),a=toNum(this.pop()); this.push(a*b); break; }
        case 'divide': { const b=toNum(this.pop()),a=toNum(this.pop()); this.push(b===0?0:a/b); break; }
        case 'modulo': { const b=toNum(this.pop()),a=toNum(this.pop()); this.push(b===0?0:a%b); break; }
        case 'equals': { const b=toNum(this.pop()),a=toNum(this.pop()); this.push(a===b?1:0); break; }
        case 'less': { const b=toNum(this.pop()),a=toNum(this.pop()); this.push(a<b?1:0); break; }
        case 'and': { const b=toBool(this.pop()),a=toBool(this.pop()); this.push((a&&b)?1:0); break; }
        case 'or': { const b=toBool(this.pop()),a=toBool(this.pop()); this.push((a||b)?1:0); break; }
        case 'not': { const a=toBool(this.pop()); this.push(a?0:1); break; }
        case 'stringequals': { const b=toStr(this.pop()),a=toStr(this.pop()); this.push(a===b?1:0); break; }
        case 'stringadd': { const b=toStr(this.pop()),a=toStr(this.pop()); this.push(a+b); break; }
        case 'stringless': { const b=toStr(this.pop()),a=toStr(this.pop()); this.push(a<b?1:0); break; }
        case 'stringlength': { const a=toStr(this.pop()); this.push(cp932Len(a)); break; }
        case 'mbstringlength': { const a=toStr(this.pop()); this.push(a.length); break; }
        case 'stringextract': {
          const cnt=toNum(this.pop()), start=toNum(this.pop()), s=toStr(this.pop());
          this.push(cp932Extract(s,start,cnt)); break; }
        case 'mbstringextract': {
          const cnt=toNum(this.pop()), start=toNum(this.pop()), s=toStr(this.pop());
          this.push(s.substr(start-1,cnt)); break; }
        case 'chartoascii': case 'mbchartoascii': { const s=toStr(this.pop()); this.push(s.length?s.charCodeAt(0):0); break; }
        case 'asciitochar': case 'mbasciitochar': { const n=toNum(this.pop()); this.push(String.fromCharCode(n)); break; }
        case 'tointeger': { this.push(Math.trunc(toNum(this.pop()))); break; }
        case 'randomnumber': { const n=toNum(this.pop()); this.push(Math.floor(Math.random()*n)); break; }
        case 'gettime': { this.push(Math.floor(performance.now() - (this.player._t0||0))); break; }
        case 'getvariable': {
          const nm=toStr(this.pop());
          const gv=this.target? this.target.getVar(nm) : undefined;
          this.push(gv);
          break; }
        case 'setvariable': {
          const val=this.pop(); const nm=toStr(this.pop());
          if(this.target) this.target.setVar(nm,val);
          break; }
        case 'getproperty': {
          const idx=toNum(this.pop()); const tgt=toStr(this.pop());
          const clip=this.target? this.target.resolveTarget(tgt) : null;
          this.push(clip && clip.getProp? clip.getProp(idx):0);
          break; }
        case 'setproperty': {
          const val=this.pop(); const idx=toNum(this.pop()); const tgt=toStr(this.pop());
          const clip=this.target? this.target.resolveTarget(tgt) : null;
        if (clip && clip.setProp){ clip.setProp(idx,val); }
          break; }
        case 'settarget': {
          const t=op[1];
          this.target = t===''? this.clip : this.clip.resolveTarget(t);
          break; }
        case 'settarget2': {
          const t=toStr(this.pop());
          this.target = t===''? this.clip : this.clip.resolveTarget(t);
          break; }
        case 'pop': this.pop(); break;
        case 'play': if(this.target) this.target.playing=true; break;
        case 'stop': if(this.target) this.target.playing=false; break;
        case 'stopsounds': if(this.player&&this.player.stopAllSounds) this.player.stopAllSounds(); break;
        case 'nextframe': if(this.target&&this.target.gotoFrame) this.target.gotoFrame(Math.min(this.target.frame+1,this.target.totalFrames-1)); break;
        case 'prevframe': if(this.target&&this.target.gotoFrame) this.target.gotoFrame(Math.max(this.target.frame-1,0)); break;
        case 'gotoframe': if(this.target&&this.target.gotoFrame) this.target.gotoFrame(op[1], false); break;
        case 'gotolabel': if(this.target&&this.target.gotoLabel) this.target.gotoLabel(op[1], false); break;
        case 'gotoframe2': { const f=this.pop(); if(this.target&&this.target.gotoFrameExpr) this.target.gotoFrameExpr(f, (op[1]&1)!==0); break; }
        case 'call': { // call frame as subroutine
          const spec=this.pop();
          this._callFrame(spec, callDepth);
          break; }
        case 'jump': jumpTo=idxByAddr[op[1]]; break;
        case 'if': { const c=toBool(this.pop()); if (c) jumpTo=idxByAddr[op[1]]; break; }
        case 'trace': this.pop(); break;
        case 'clonesprite': { const d=this.pop(),t=this.pop(),s=this.pop(); this._duplicate(s,t,d); break; }
        case 'removesprite': { const t=toStr(this.pop()); this._removeClip(t); break; }
        case 'startdrag': { this.pop(); this.pop(); /*rough*/ break; }
        case 'enddrag': break;
        case 'geturl': this._getURL(op[1],op[2]); break;
        case 'geturl2': { this.pop(); this.pop(); break; }
        case 'togglequality': break;
        case 'waitforframe': break;
        // FsCommand2 (0x2D) is unknown to Ruffle 0.7.1 (Action::Unknown) and
        // must be a true no-op: nothing popped, nothing pushed, no vars set.
        case 'fscommand2': break;
        case 'increment': this.push(toNum(this.pop())+1); break;
        case 'decrement': this.push(toNum(this.pop())-1); break;
        case 'end': return;
        default:
          // unknown: ignore
          break;
      }
      if (jumpTo!==null && jumpTo!==undefined) i=jumpTo; else i++;
    }
  }

  _callFrame(spec, callDepth){
    // spec may be "label" or "path:label" or frame number, on current target
    let clip=this.target, label=toStr(spec);
    if (!clip) return; // null target (tellTarget on missing clip) → no-op
    if (label.indexOf(':')>=0){ const idx=label.lastIndexOf(':'); clip=this.target.resolveTarget(label.slice(0,idx)); label=label.slice(idx+1); if(!clip) return; }
    let fidx=clip.labelMap[label];
    // ActionCall: a numeric frame operand is 1-based (frame 1 = first frame).
    // Verified: sp179 f0..f2 all `call "4"` and sp179 has only frames 0..3,
    // so the operand must be 1-based or it would be out of range.
    if (fidx===undefined){ const n=parseInt(label,10); if(!isNaN(n) && n>=1) fidx=n-1; }
    if (fidx===undefined) return;
    const f=clip.def.frames[fidx];
    if (!f || !f.actions) return;
    const sub=new AVM1(this.player, clip);
    sub.target=clip;
    sub.stack=this.stack; // share stack (Flash4 call shares? Actually ActionCall uses same? use fresh)
    sub.run(f.actions, callDepth+1);
  }

  _getURL(url,target){
    if (url && /^https?:/.test(url)){ try{ window.open(url,'_blank','noopener'); }catch(e){} }
  }

  _duplicate(src,target,depth){
    const s=this.target.resolveTarget(toStr(src));
    if (!s || !s.def) return;
    // Flash: duplicateMovieClip inserts the clone as a SIBLING of the source --
    // same parent, source's local matrix. Parenting it under `this.target`
    // instead silently drops the parent's transform (dot root f0 clones "m/g0",
    // "m/x0" ... which live under a 0.5-scaled clip: the grid rendered at 2x and
    // shape8 landed off-stage while Ruffle kept both inside "m").
    const par = (s.parent && s.parent.children) ? s.parent : this.target;
    const clone=new Clip(this.player, s.def, par, toStr(target));
    clone.matrix=s.matrix.slice(); clone.props=Object.assign({},s.props);
    // Ruffle clone_sprite copies matrix/color_transform/drawing only -- never
    // _visible (rufflesrc/movie_clip.rs "Definitely not Object properties").
    // dot hides template clips (m/m, m/ran0 ...) via setproperty _visible=0 at
    // root f0, then clones them at f11: inheriting _visible hides every cell,
    // so painted frames (f6=#FFCCCC) never show on screen.
    clone.props._visible=1;
    clone._byScript=true;   // dynamic instance: survives display-list rebuilds (gotos)
    par.children[toNum(depth)+16384]=clone;
    // Flash: duplicateMovieClip builds the clone's frame-1 display immediately,
    // so scripted paths in the same script (settarget "c55/e/m") resolve.
    // Run f0's script now too (same FIFO as _doPlace): a later goto in this
    // action list must override f0, not the other way around.
    if (!clone._initialized && !clone._built0){
      clone._built0 = true;
      const f0 = clone.def.frames && clone.def.frames[0];
      if (f0){
        for (const rd of (f0.remove||[])) delete clone.children[rd];
        for (const p of (f0.place||[])) clone._doPlace(p);
      }
      if (!clone._initialized){
        clone._initialized = true;
        clone._runActions(0);
      }
    }
  }
  _removeClip(t){
    const c=this.target.resolveTarget(toStr(t));
    if (c && c.parent){
      for (const d in c.parent.children){ if (c.parent.children[d]===c){ delete c.parent.children[d]; break; } }
    }
  }
}

window.AVM1=AVM1;
window.cp932Len=cp932Len;
window.cp932Extract=cp932Extract;
