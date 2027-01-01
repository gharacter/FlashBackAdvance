// Minimal Flash Lite 1.1 (AVM1 / Flash 4) runtime for the extracted lines.swf JSON.
// Renders shapes/sprites via Canvas, runs AVM1 actions, binds EditText to variables.
"use strict";

const TWIP = 20;
var BITMAP_IMG = {};   // bitmapId -> HTMLImageElement (loaded by Player.loadBitmaps)

// SWF version of the currently loaded movie (DATA.version). AVM1 coercions are
// version-gated in Flash/Ruffle (see toNum / string_to_f64).
var SWF_VERSION = 4;

// ---------- value helpers (Flash4: values are strings, auto-convert) ----------
function toNum(v){
  if (typeof v === 'number') return v;
  // Ruffle value.rs primitive_as_number: Undefined/Null -> 0 for SWF < 7, NaN for >= 7.
  if (v === undefined || v === null) return SWF_VERSION < 7 ? 0 : NaN;
  if (v === '') return 0;
  const n = parseFloat(v);
  // Ruffle string_to_f64: non-strict (SWF < 5) and Flash's own leniency map
  // unparsable strings to 0 in every SWF version we target.
  return isNaN(n) ? 0 : n;
}
function toBool(v){
  // SWF < 7 (Ruffle Value::as_bool): strings convert via parseFloat (fail -> 0),
  // true iff !isNaN && != 0. Empty string / "0" / "abc" are all false.
  if (v === undefined || v === null || v === false) return false;
  if (typeof v === 'number') return v !== 0 && !isNaN(v);
  if (typeof v === 'string') return toNum(v) !== 0;
  return true;
}
function toStr(v){
  if (v === undefined || v === null) return '';
  if (typeof v === 'number'){
    if (Number.isInteger(v)) return String(v);
    return String(v);
  }
  return String(v);
}
// Case-insensitive key lookup (Ruffle PropertyMap): SWF <= 6 variable/property
// names are case-insensitive, SWF 7+ case-sensitive. Returns the stored key or null.
function ciKey(obj, key){
  if (key in obj) return key;
  const lk = String(key).toLowerCase();
  for (const k in obj){ if (k.toLowerCase() === lk) return k; }
  return null;
}

// ---------- Player ----------
class Player {
  constructor(data, canvas, assetUrls){
    this.data = data;
    this.canvas = canvas;
    // Optional {filename: url} for assets held in memory (in-browser SWF
    // conversion). Keys are the same names data.bitmaps/sounds use in `file`.
    this.assetUrls = assetUrls || null;
    // Bitmap ids are only unique within one movie; a second Player would
    // otherwise keep rendering the previous movie's images.
    BITMAP_IMG = {};
    SWF_VERSION = data.version || 4;
    this.ctx = canvas.getContext('2d');
    this.shapes = data.shapes;
    this.sprites = data.sprites;
    this.buttons = data.buttons;
    this.edittexts = data.edittexts || {};
    this.texts = data.texts || {};          // DefineText id -> {bounds,matrix,gb,ab,recs}
    this.fontglyphs = data.fontglyphs || {}; // DefineFont2/3 id -> {scale, glyphs}
    this.fonts = data.fonts || {};        // fontId -> declared device-font name (CP932 from SWF)
    this.fontDefault = data.font || null; // JSON "font": family used instead of the declared name
    this.fontMap = data.fontMap || {};    // JSON "fontMap": {fontId: family} per-font override
    this.bitmaps = data.bitmaps || {};
    this.sounds = data.sounds || {};
    this.audio = {};          // soundId -> AudioBuffer
    this.audioCtx = null;
    this.lastSources = [];    // recent BufferSources (debug/inspection)
    this._live = new Set();   // currently-sounding nodes (StopSounds target)
    this.scale = 1;
    this.offX = 0;             // stage origin in canvas device-px (centered contain)
    this.offY = 0;
    this._pending = new Set();
    this.root = new Clip(this, {frames:data.frames}, null, '_root');
    this.root.absPath = '_root';
    this._t0 = performance.now();  // movie start (GetTime returns ms since here)
    this.keyQueue = [];
    this.pressedKeys = {};
    // Flash/Ruffle: the mouse starts at stage (0,0) before any move event
    // (Ruffle Player.mouse_position = Point::ZERO, mouse_in_stage = true), so
    // a full-screen button under the origin receives RollOver on frame 1.
    this._ptr = {x:0, y:0, down:false};
    this._hover = null;      // ButtonInst currently under the pointer
    this._downBtn = null;    // ButtonInst that received pointerdown
    this._focus = null;      // focused EditText (TextInst) receiving key input
    this._bndCache = {};
  }
  getSprite(id){ return this.sprites[id]; }
  // Device-font resolution (Flash declares a font *name* per text; the browser only
  // matches installed families, so we build a stack):
  //   priority: ?font= (URL) > JSON fontMap[fontId] > JSON font > SWF declared name
  //   then the default family (MS Gothic = the phone's等幅 look) and cross-platform
  //   monospace fallbacks, ending in the generic `monospace`.
  fontStack(fontId){
    const q = s => '"'+String(s).replace(/["\\]/g,'')+'"';
    const parts = [];
    const ov = Player.fontOverride || (this.fontMap && this.fontMap[fontId]) || this.fontDefault;
    if (ov) parts.push(q(ov));
    else { const nm=this.fonts[fontId]; if (nm) parts.push(q(nm)); }
    parts.push('"MS Gothic"','"ＭＳ ゴシック"','"Hiragino Kaku Gothic ProN"','"Osaka"',
               '"Noto Sans CJK JP"','monospace');
    return parts.join(',');
  }
  _audioCtx(){
    if (!this.audioCtx){
      const AC=window.AudioContext||window.webkitAudioContext;
      if (AC) this.audioCtx=new AC();
    }
    return this.audioCtx;
  }
  // Resolve an asset filename to a fetchable URL: in-memory assets first,
  // then an absolute URL already stored in `file`, then base + '/' + file.
  _assetUrl(root, file){
    if (this.assetUrls && this.assetUrls[file]) return this.assetUrls[file];
    if (/^[a-z][a-z0-9+.\-]*:/i.test(file)) return file;
    return root + '/' + file;
  }
  loadSounds(base){
    const ctx=this._audioCtx();
    if (!ctx) return Promise.resolve();
    const jobs=[];
    const root=base.replace(/\/$/,'');
    for (const id in this.sounds){
      if (this.audio[id]) continue;
      const s=this.sounds[id];
      const stem=(s.file||('sound_'+id+'.bin')).replace(/\.(bin|mmf)$/,'');
      // The .bin payload is usually HVTool MMF, which decodeAudioData cannot
      // read; playback goes through the pre-converted server audio and
      // silently drops when neither candidate exists:
      //   assets/<game>/sound_N.mp3  most games incl. metro (VBR since
      //     2026-12; _trimSilence below removes encoder padding, so the
      //     looping BGM keeps its exact loop point)
      //   assets/<game>/sound_N.wav  munou/gj21
      const cands=[stem+'.mp3', stem+'.wav'];
      const attempt=i=>{
        if (i>=cands.length) return Promise.resolve();
        const url=this._assetUrl(root, cands[i]);
        // file:// cannot fetch relative paths (Chrome blocks the scheme); audio
        // is silent offline by design — skip straight to the next candidate.
        if (location.protocol==='file:' && !/^[a-z][a-z0-9+.\-]*:/i.test(url)) return attempt(i+1);
        // no-store: python -m http.server sends no Cache-Control, so the
        // heuristic cache would keep serving an old WAV even across hard
        // reloads (fetch() is not busted by ignoreCache either).
        return fetch(url, {cache:'no-store'})
          .then(r=>{ if(!r.ok) throw new Error(r.status); return r.arrayBuffer(); })
          .then(ab=>ctx.decodeAudioData(ab))
          .then(buf=>{
            this.audio[id]=this._trimSilence(buf);
            this._flushPendingSounds(id);
          })
          .catch(()=>attempt(i+1));
      };
      jobs.push(attempt(0));
    }
    return Promise.all(jobs);
  }
  // HVTool hold recordings pad lead/trail silence (e.g. metro SFX ~9s tail,
  // sound36 0.8s tail). Web Audio loop restarts at buffer end, so trail
  // silence delays every loop; lead silence delays the audible start.
  // Trim to the active region (+ small pad) so loop period and start match
  // the original MMF content.
  _trimSilence(buf){
    const ch=buf.numberOfChannels, n=buf.length, sr=buf.sampleRate;
    if (!n) return buf;
    const data=[];
    for (let c=0;c<ch;c++) data.push(buf.getChannelData(c));
    const thr=0.002;
    const pad=Math.floor(sr*0.02);
    let first=0, last=n-1;
    outer:
    for (let i=0;i<n;i++){
      for (let c=0;c<ch;c++){ if (Math.abs(data[c][i])>thr){ first=i; break outer; } }
    }
    outer:
    for (let i=n-1;i>=first;i--){
      for (let c=0;c<ch;c++){ if (Math.abs(data[c][i])>thr){ last=i; break outer; } }
    }
    first=Math.max(0, first-pad);
    last=Math.min(n-1, last+pad);
    if (first===0 && last===n-1) return buf;
    const len=last-first+1;
    const out=this._audioCtx().createBuffer(ch, len, buf.sampleRate);
    for (let c=0;c<ch;c++){
      const dst=out.getChannelData(c);
      for (let i=0;i<len;i++) dst[i]=data[c][first+i];
    }
    return out;
  }
  _flushPendingSounds(id){
    if (!this._pendingSounds || !this._pendingSounds.length) return;
    const key=String(id);
    const rest=[];
    for (const p of this._pendingSounds){
      if (String(p.id)===key) this.playSound(p.id, p.opts);
      else rest.push(p);
    }
    this._pendingSounds=rest;
  }
  playSound(id, opts){
    if (typeof opts === 'boolean') opts={loop:opts};
    opts=opts||{};
    const ctx=this._audioCtx();
    if (!ctx) return null;
    if (ctx.state==='suspended') ctx.resume().catch(()=>{});
    const buf=this.audio[id];
    if (!buf){
      // StartSound can fire before loadSounds finishes. Queue instead of
      // dropping so BGM/SFX still start when the buffer arrives.
      if (this.sounds && this.sounds[id]){
        (this._pendingSounds=this._pendingSounds||[]).push({id, opts:{...opts}});
      }
      return null;
    }
    // StartSound SoundInfo sync flags.
    if (opts.noMultiple){
      for (const e of this._live){ if (e.id===id) return null; }
    }
    if (opts.stop){
      // SyncStop: stop this sound and do not start it.
      for (const e of [...this._live]){
        if (e.id!==id) continue;
        try { e.src.stop(0); } catch(_){}
        try { e.src.disconnect(); } catch(_){}
        this._live.delete(e);
      }
      return null;
    }
    // Flash Lite device sound: one sound at a time (i-mode spec). A new
    // StartSound replaces whatever is currently audible instead of stacking
    // on top of it, so BGM transitions (gj21 161->162) are clean swaps.
    this.stopAllSounds();
    // A live StartSound supersedes any still-queued pre-decode plays.
    this._pendingSounds=[];
    const src=ctx.createBufferSource();
    src.buffer=buf;
    src.loop=!!opts.loop;
    src.connect(ctx.destination);
    src.start();
    const entry={id, src};
    this._live.add(entry);
    src.onended = ()=>{ this._live.delete(entry); };
    this.lastSources.push({id, t:ctx.currentTime, dur:buf.duration});
    if (this.lastSources.length>8) this.lastSources.shift();
    return src;
  }
  stopAllSounds(){
    for (const e of this._live){
      try { e.src.stop(0); } catch(_){}
      try { e.src.disconnect(); } catch(_){}
    }
    this._live.clear();
  }
  loadBitmaps(base){
    const jobs=[];
    for (const id in this.bitmaps){
      if (BITMAP_IMG[id]) continue;
      const b=this.bitmaps[id];
      jobs.push(new Promise(res=>{
        const img=new Image();
        img.onload=()=>{ BITMAP_IMG[id]=img; for (const k in BM_TINT_CACHE) delete BM_TINT_CACHE[k]; res(); };
        img.onerror=()=>res();
        img.src=this._assetUrl(base.replace(/\/$/,''), b.file);
      }));
    }
    return Promise.all(jobs);
  }
  step(){
    this._tick=(this._tick|0)+1;
    // Two-phase tick: advance the whole tree's playheads (remove/place tags)
    // first, THEN run the queued action lists top-down - Ruffle runs do_action
    // after the tree-wide advance (movie_clip_do queues them, runs post-advance).
    // catalina root f1 syncs s/s to /c/s._currentframe; with per-clip
    // advance+actions interleaving, root's script ran before c/s advanced and
    // left the black note one frame behind the yellow one (bug #6).
    this.root._advanceTick();
    this.root._execTick();
    this._flushGotos();
    // Hover re-check after the frame's tags + actions + goto flushes, matching
    // Ruffle's update_mouse_state (runs at the end of every Player::update).
    this._syncHover();
    // RollOver/RollOut fired by the hover re-check may issue gotos; run their
    // target scripts before the frame is painted (same-tick goto semantics).
    this._flushGotos();
  }
  // Flash executes a goto'd frame's actions in the same tick (right after the
  // action list that issued the goto finishes), not on the following tick.
  _markPending(clip){ this._pending.add(clip); }
  _flushPending(){
    let guard=0;
    while (guard++ < 64){
      let did=false;
      // Flash's frame-script queue is FIFO: a clip's frame1 script is queued at
      // placement, a goto queues the target frame's script after it, so f0 runs
      // FIRST. Run _initNew (first-tick scripts) before pending goto actions -
      // gj21 sprite73 f0 `set c` and drop141_d sp110 f0's state read depend on
      // it seeing the pre-goto state (and not the target frame's side effects).
      if (this._initNew()) did=true;
      const list=[...this._pending];
      this._pending.clear();
      for (const c of list){
        if (c._pendingRun){ c._pendingRun=false; c._runActions(c.frame); did=true; }
      }
      if (!did) break;
    }
  }
  // Drain goto + first-tick queues before any synchronous paint. Flash runs a
  // goto's target frame script within the same event that issued the goto;
  // pointer/key handlers render immediately, so a deferred script would paint
  // the pre-script state for one frame (munou gear press: sprite197 f2 places
  // the もちもの window (iv), its frame script hides it via _visible=0 next
  // tick -> one-frame flash, task_memo L61). Also covers clips queued during
  // CHILD recursion landing after root's action list ran _flushF0Tree: their
  // frame-0 script would wait for the next tick and the frame painted between
  // the two ticks shows pre-script state (heisei battery-test face parts and
  // the gallery mouth settle one frame late without this drain). Frame-0
  // scripts may issue gotos/places, so alternate until the tree is quiet.
  _flushGotos(){
    this._flushPending();
    let g=0;
    while (this._sqAny && g++ < 16){
      this._sqAny=false;
      this.root._flushF0Tree();
      this._flushPending();
    }
  }
  // Clips created after the main recursion (by a goto rebuild during the flush)
  // must still run their first frame script this tick.
  _initNew(){
    let did=false;
    const stack=[this.root];
    while (stack.length){
      const c=stack.pop();
      if (!c._initialized){ c._initFirst(); did=true; }
      for (const d in c.children){ const ch=c.children[d]; if (ch instanceof Clip) stack.push(ch); }
    }
    return did;
  }
  render(){
    const ctx=this.ctx;
    const cw=this.canvas.width, ch=this.canvas.height;
    const s=this.scale, ox=this.offX, oy=this.offY;
    const dims=(this.data&&this.data.dims)||[cw,ch];
    ctx.setTransform(1,0,0,1,0,0);
    // Nearest-neighbour for bitmap fills (createPattern) upscaled to the
    // high-res canvas: feature-phone pixel art must stay crisp, not blur
    // (task_memo L69 — Flash smooths, user wants Ruffle-styleくっきり).
    // Set every render: assigning canvas.width/height (fitCanvas on resize)
    // resets all context state back to the default (true).
    ctx.imageSmoothingEnabled=false;
    ctx.clearRect(0,0,cw,ch);
    // Fill entire canvas with stage bg (Flash paints stage color across the
    // whole player viewport; letterbox is bg-colored, not transparent). Content
    // outside dims stays visible — feature-phone SWFs place elements beyond
    // the nominal stage rect.
    ctx.fillStyle=this.data.bg||'#000';
    ctx.fillRect(0, 0, cw, ch);
    ctx.save();
    ctx.__devScale=s;
    ctx.translate(ox, oy);
    ctx.scale(s, s);
    this.root.render(ctx, {mul:[256,256,256,256],add:[0,0,0,0]});
    ctx.restore();
  }

  // ---------- pointer input (DefineButton2 mouse conditions) ----------
  // cond.flags bits (SWF spec): 1=rollOver 2=rollOut 4=press 8=release
  //   0x10=dragOut (leave while pressed) 0x20=dragOver (enter while pressed)
  //   0x40=releaseOutside; keyPress bits are ORed with the mouse bits (Ruffle
  //   ButtonActionCondition::matches), so a cond with keyPress set also fires here.
  pointerMove(x,y){
    this._ptr.x=x; this._ptr.y=y;
    const t=this._pickButton(x,y);
    const prev=this._hoverAlive()? this._hover : null;   // a goto may have destroyed the old hover
    if (this._hover && !prev) this._hover=null;
    if (t!==prev){
      if (prev){
        if (this._ptr.down){ this._fire(prev,0x10); if (prev.state==='down') prev.state='up'; }
        else { this._fire(prev,0x02); prev.state='up'; }
      }
      if (t){
        if (this._ptr.down){ this._fire(t,0x20); t.state='down'; }
        else { this._fire(t,0x01); t.state='over'; }
      }
      this._hover=t;
    } else if (t){
      if (this._ptr.down){ if (t.state!=='down') t.state='down'; }
      else if (t.state!=='over'){ t.state='over'; this._fire(t,0x01); }
    }
    this._flushGotos();
    this.render();
  }
  pointerDown(x,y){
    this._ptr.x=x; this._ptr.y=y; this._ptr.down=true;
    const t=this._pickButton(x,y);
    this._downBtn=t; this._hover=t;
    // click on an editable EditText focuses it (AVM1 input); buttons/empty blur
    this._focus = t ? null : this._pickText(x,y);
    if (t){ t.state='down'; this._fire(t,0x04); }
    this._flushGotos();
    this.render();
  }
  pointerUp(x,y){
    this._ptr.x=x; this._ptr.y=y; this._ptr.down=false;
    const t=this._pickButton(x,y);
    const d=this._downBtn; this._downBtn=null;
    if (d){
      if (t===d){ this._fire(d,0x08); d.state = t ? 'over' : 'up'; }
      else { this._fire(d,0x40); d.state='up'; }
    }
    // Hover transitions must not be assigned bare here: a press/reload goto may
    // have rebuilt the display under a stationary cursor (mel-act btn366
    // press -> gotoframe 0 -> full-screen btn138 re-placed). Firing RollOver
    // now would run before the goto's frame-0 script (en='0' reset), and
    // assigning _hover without the event leaves _syncHover skipping forever.
    // Leave the hover empty and let step()'s _syncHover fire it after f0.
    const prev=this._hoverAlive()? this._hover : null;
    if (this._hover && !prev) this._hover=null;
    if (t===prev){
      if (t) t.state='over';
      this._hover=t;
    } else if (prev){
      this._fire(prev,0x02); prev.state='up';
      if (t){ this._fire(t,0x01); t.state='over'; }
      this._hover=t;
    } else {
      this._hover=null;
    }
    this._flushGotos();
    this.render();
  }
  // Is the button instance still on the display list (itself + ancestors
  // present in their parent's children)? A goto rebuild may have destroyed it.
  _hoverAlive(){
    let c=this._hover;
    if (!c) return false;
    while (c && c!==this.root){
      const p=c.parent;
      if (!p || !p.children) return false;
      let found=false;
      for (const d in p.children){ if (p.children[d]===c){ found=true; break; } }
      if (!found) return false;
      c=p;
    }
    return c===this.root;
  }
  // Ruffle update_mouse_state() runs after every frame's action flush
  // (Player::update -> update_mouse_state, is_mouse_moved=false): while no
  // hover is registered it re-picks at the current mouse position and fires
  // RollOver/RollOut on change, and it drops a hover whose instance was
  // removed or hidden. Without this, a goto that re-places the buttons under
  // a stationary cursor never re-fires RollOver - mel-act's full-screen
  // btn138 (rollOver -> /:en='1') stayed un-hovered after 「戻る」 and the
  // menu never came back (f1's en>0 gate kept b hidden).
  _syncHover(){
    if (this._ptr.down) return;      // drag transitions are handled by pointerMove
    let skip = this._hover != null;  // Ruffle: skip when hovered.is_some() && !moved
    if (this._hover){
      if (!this._hoverAlive()) this._hover = null;           // removed -> cleared, no event this beat
      else if (this._hover.props && this._hover.props._visible===0) skip = false;
    }
    if (skip) return;
    const cur=this._hover;
    const t=this._pickButton(this._ptr.x, this._ptr.y);
    if (cur!==t){
      if (cur){ this._fire(cur,0x02); cur.state='up'; }
      if (t){ this._fire(t,0x01); t.state='over'; }
    }
    this._hover=t;
  }
  _fire(btn, mask){
    // Ruffle ButtonActionCondition::matches: mouse bits AND keyPress are ORed --
    // a cond with keyPress set still fires on matching mouse state.
    const conds=btn.def.conds||[];
    for (const cond of conds){
      if ((cond.flags||0) & mask){
        const vm=new AVM1(this, btn.parent);
        vm.target=btn.parent;
        vm.run(cond.actions);
      }
    }
  }
  // topmost editable EditText under (x,y); clips only (not button records)
  _pickText(x,y){ return this._pickTextIn(this.root, [1,0,0,1,0,0], x, y); }
  _pickTextIn(clip, m, x, y){
    if (clip.props && clip.props._visible===0) return null;
    const depths=Object.keys(clip.children).sort(depthSort).reverse();
    for (const d of depths){
      const c=clip.children[d];
      if (!c) continue;
      if (c.props && c.props._visible===0) continue;
      if (c instanceof Clip){
        const wm=mmul(m, matPx(c.effMatrix()));
        const r=this._pickTextIn(c, wm, x, y);
        if (r) return r;
      } else if (c instanceof TextInst){
        if (c.def.readonly) continue;
        const b=c.def.bounds;
        if (!b) continue;
        const wm=mmul(m, matPx(c.matrix));
        const p=mpt(minv(wm), x, y);
        const lx=p[0], ly=p[1];
        if (lx>=b[0]/TWIP && lx<=b[1]/TWIP && ly>=b[2]/TWIP && ly<=b[3]/TWIP) return c;
      }
    }
    return null;
  }
  // key input for the focused EditText; returns true when the field consumed it
  inputKey(code, ch){
    const f=this._focus;
    if (!f) return false;
    if (!(f instanceof TextInst) || f.def.readonly){ this._focus=null; return false; }
    let text;
    if (f.def.var) text=f._boundText();
    else text=(f._text!==undefined)?f._text:(f.def.text||'');
    if (code===8){ if(text) text=text.slice(0,-1); }
    else if (code===13){ text += f.def.multiline ? '\r' : ''; }
    else if (ch && ch.length===1 && ch.charCodeAt(0)>=32){ text += ch; }
    else return false;
    if (f.def.var) f.parent.setVar(f.def.var, text);
    else f._text=text;
    this.render();
    return true;
  }
  _pickButton(x,y){ return this._pick(this.root, [1,0,0,1,0,0], x, y); }
  _pick(clip, m, x, y){
    const depths=Object.keys(clip.children).sort(depthSort).reverse();
    for (const d of depths){
      const c=clip.children[d];
      if (!c) continue;
      if (c.props && c.props._visible===0) continue;
      if (c instanceof Clip){
        const wm=mmul(m, matPx(c.effMatrix()));
        const r=this._pick(c, wm, x, y);
        if (r) return r;
      } else if (c instanceof ButtonInst){
        const bm=mmul(m, matPx(c.matrix));
        if (this._btnHit(c, bm, x, y)) return c;
      }
    }
    return null;
  }
  _btnHit(btn, wm, x, y){
    const recs=btn.def.records||[];
    let list=recs.filter(r=>r.states & 0x08);
    if (!list.length) list=recs;
    for (const r of list){
      const sw=mmul(wm, matPx(r.matrix));
      const inv=minv(sw);
      const p=mpt(inv, x, y);
      const sh=this.shapes[r.id];
      if (sh){
        if (shapeHit(sh, p[0], p[1])) return true;
      } else {
        const b=this._charBounds(r.id);
        if (b && p[0]>=b[0]/TWIP && p[0]<=b[1]/TWIP && p[1]>=b[2]/TWIP && p[1]<=b[3]/TWIP) return true;
      }
    }
    return false;
  }
  // bounds [x0,x1,y0,y1] in TWIP of a shape/sprite/edittext character (local space)
  _charBounds(id, depth){
    if (id===undefined || id===null) return null;
    if (this._bndCache[id]) return this._bndCache[id];
    const sh=this.shapes[id];
    if (sh){ this._bndCache[id]=sh.bounds; return sh.bounds; }
    // Button hit records may reference a DefineEditText (drop btn139/319 use
    // et138 as a large invisible hit area). Flash hit-tests its bounds box.
    const et=this.edittexts[id];
    if (et && et.bounds){ this._bndCache[id]=et.bounds; return et.bounds; }
    const tx=this.texts[id];
    if (tx && tx.bounds){ this._bndCache[id]=tx.bounds; return tx.bounds; }
    const sp=this.sprites[id];
    if (!sp){ this._bndCache[id]=null; return null; }
    if ((depth||0)>8){ this._bndCache[id]=null; return null; }
    let b=null;
    const merge=(bb)=>{ if(!bb) return; if(!b) b=[bb[0],bb[1],bb[2],bb[3]]; else { b[0]=Math.min(b[0],bb[0]); b[1]=Math.max(b[1],bb[1]); b[2]=Math.min(b[2],bb[2]); b[3]=Math.max(b[3],bb[3]); } };
    for (const f of (sp.frames||[])){
      for (const p of (f.place||[])){
        if (p.err || p.id===undefined) continue;
        const cb=this._charBounds(p.id, (depth||0)+1);
        if (!cb) continue;
        if (p.matrix) merge(xformBounds(p.matrix, cb));
        else merge(cb);
      }
    }
    this._bndCache[id]=b;
    return b;
  }
}

// ---------- Display object: Clip (MovieClip / sprite instance) ----------
class Clip {
  constructor(player, def, parent, name){
    this.player = player;
    this.def = def;                 // {frames:[...]}
    this.parent = parent;
    this.name = name || '';
    this.vars = {};                 // timeline variables
    this.children = {};             // depth -> child object
    this.matrix = [1,0,0,1,0,0];
    this.cxform = null;
    this.frame = 0;                 // 0-based current frame index
    this.playing = true;
    this.totalFrames = def.frames ? def.frames.length : 1;
    this.props = {_x:0,_y:0,_xscale:100,_yscale:100,_alpha:100,_visible:1,_rotation:0};
    this._asSet = {};  // track which props AS has explicitly set (sticky across gotos)
    // Ruffle/Flash TRANSFORMED_BY_SCRIPT: once AS sets x/y/scale/rot/alpha,
    // PlaceObject tags (including goto-reuse) must not overwrite matrix/cxform.
    // Never cleared for the instance lifetime (matches Ruffle apply_place_object).
    this._xformByScript = false;
    this.labelMap = {};
    if (def.frames){
      def.frames.forEach((f,i)=>{ if(f.label) this.labelMap[f.label]=i; });
    }
    this._initialized = false;
    this._built0 = false;
    // Frame whose place/remove tags this.children already reflects.
    // -1 = nothing applied yet. _runFrame / _rebuildTo / the frame-0 build in
    // _doPlace advance it; _rebuildTo uses it to tell Ruffle's two goto paths
    // apart (fast-forward replays only the delta and destroys on RemoveObject,
    // rewind aggregates 0..target and keeps children that survive_rewind).
    this._built = -1;
    // Two-phase tick (Flash/Ruffle model): _advanceTick queues the frame's
    // action list here, _execTick runs it after the whole tree advanced.
    this._qact = null;              // frame idx queued for _execTick (null = none)
    this._qactFull = false;         // also flush _sq + stamp _built after actions
    this._gotoPending = null;
  }

  // resolve a target path string to a Clip; returns null when any path component is missing
  resolveTarget(path){
    if (path === '' || path === undefined || path === null) return this;
    let cur = this;
    let p = path;
    if (p.charAt(0)==='/'){ cur = this.player.root; p = p.slice(1); }
    if (p==='') return cur;
    const parts = p.split('/');
    for (const part of parts){
      if (part==='' ) continue;
      if (part==='..'){ cur = cur.parent || cur; }
      else if (cur && cur.children){
        let found=null;
        for (const d in cur.children){ if (cur.children[d].name===part){ found=cur.children[d]; break; } }
        if (!found) return null;
        cur = found;
      } else {
        return null;
      }
    }
    return cur;
  }

  // variable get/set with path support ("/:x", "../:x", "name:x", "x")
  // Ruffle: bare names resolve up the scope chain (clip -> parents -> root, Scope::resolve);
  // path names ("a:b", "/st:a") resolve only on the targeted clip.
  // Bare sets always write to the executing timeline (Scope::set stops at Target scope).
  getVar(name, localOnly){
    let {clip,key,scope} = this._resolveVar(name);
    if (!clip) return undefined;   // tellTarget on a missing clip: read yields undefined
    const ci = SWF_VERSION < 7;    // Ruffle: case-insensitive variable names for SWF <= 6
    for (let c = clip; c; c = c.parent){
      let k = ci ? ciKey(c.props, key) : (key in c.props ? key : null);
      if (k !== null) return c.props[k];
      k = ci ? ciKey(c.vars, key) : (key in c.vars ? key : null);
      if (k !== null) return c.vars[k];
      if (!scope || localOnly) break;
    }
    return undefined;              // missing variable -> undefined (AVM1/Ruffle)
  }
  setVar(name,val){
    let {clip,key} = this._resolveVar(name);
    if (!clip) return;      // tellTarget on a missing clip: write is a no-op
    const ci = SWF_VERSION < 7;
    let k = ci ? ciKey(clip.props, key) : (key in clip.props ? key : null);
    if (k !== null){ clip.props[k]=val; clip._applyProp(k); return; }
    k = ci ? ciKey(clip.vars, key) : (key in clip.vars ? key : null);
    if (k !== null){ clip.vars[k]=val; return; }
    clip.vars[key]=val;
  }
  _resolveVar(name){
    name = toStr(name);
    let clip=this;
    let key=name;
    if (name.indexOf(':')>=0 || name.indexOf('/')>=0){
      let idx=name.lastIndexOf(':');
      let path, k;
      if (idx>=0){ path=name.slice(0,idx); k=name.slice(idx+1); }
      else { let s=name.lastIndexOf('/'); path=name.slice(0,s); k=name.slice(s+1); }
      clip=this.resolveTarget(path);
      key=k;
      return {clip,key,scope:false};
    }
    return {clip,key,scope:true};
  }
  _applyProp(key){ /* props applied at render via this.props */ }

  // Flash _width/_height: size of this object in its PARENT's pixel space,
  // i.e. the AABB of the local bounds transformed by the effective matrix.
  // Local bounds are [minx,maxx,miny,maxy] in TWIP (see shapeHit / _charBounds).
  // Flash reports the bounds of what is on the display list *now*, not the
  // union of every frame the character ever contains: _charBounds unions all
  // frames and reads the sot girl as 150 tall instead of 67, which flips the
  // ((c0._y+c0._height)-30) < (c1._y+c1._height) test in wm and lets the
  // rabbit walk straight through her. Fall back to the union only when the
  // clip has no built children yet.
  _localBounds(){
    if (this.charId!==undefined && this.charId!==null){
      let b=null;
      const merge=(bb)=>{ if(!bb) return; if(!b) b=[bb[0],bb[1],bb[2],bb[3]]; else { b[0]=Math.min(b[0],bb[0]); b[1]=Math.max(b[1],bb[1]); b[2]=Math.min(b[2],bb[2]); b[3]=Math.max(b[3],bb[3]); } };
      for (const d in this.children){
        const c=this.children[d];
        if (!c || typeof c._localBounds!=='function') continue;
        let cb=null;
        try { cb=c._localBounds(); } catch(e){ cb=null; }
        if (!cb) continue;
        // effMatrix, not matrix: a script-written _x/_y lives in props and only
        // effMatrix overlays it (see Clip.effMatrix). Using matrix here froze
        // the bounds of clips the game moves at runtime.
        if (c.effMatrix) merge(xformBounds(c.effMatrix(), cb));
        else if (c.matrix) merge(xformBounds(c.matrix, cb));
        else merge(cb);
      }
      if (b) return b;
      return this.player._charBounds(this.charId);
    }
    return null;                      // root (no character id)
  }
  _wh(){
    const b=this._localBounds();
    if (!b) return [0,0];
    const M=matPx(this.effMatrix());
    const x0=b[0]/TWIP, x1=b[1]/TWIP, y0=b[2]/TWIP, y1=b[3]/TWIP;
    const p1=mpt(M,x0,y0), p2=mpt(M,x1,y0), p3=mpt(M,x0,y1), p4=mpt(M,x1,y1);
    const xs=[p1[0],p2[0],p3[0],p4[0]], ys=[p1[1],p2[1],p3[1],p4[1]];
    return [Math.max.apply(null,xs)-Math.min.apply(null,xs),
            Math.max.apply(null,ys)-Math.min.apply(null,ys)];
  }
  getProp(idx){
    const map={0:'_x',1:'_y',2:'_xscale',3:'_yscale',4:'_currentframe',5:'_totalframes',
      6:'_alpha',7:'_visible',8:'_width',9:'_height',10:'_rotation'};
    const k=map[idx];
    if (k==='_currentframe') return this.frame+1;
    if (k==='_totalframes') return this.totalFrames;
    if (k==='_width' || k==='_height'){ const wh=this._wh(); return k==='_width'?wh[0]:wh[1]; }
    // _xscale/_yscale/_rotation always come from the matrix. Ruffle never
    // caches the decomposition for SWFv4 (see set_scale_rotation_cached),
    // and the scale is sqrt(a^2+b^2) — unsigned — so a flip reads back as
    // 100 with _rotation 180 instead of as -100.
    if (k==='_xscale'||k==='_yscale'||k==='_rotation'){
      const dec=matDecompose(this.matrix);
      if (k==='_xscale') return dec.sx*100;
      if (k==='_yscale') return dec.sy*100;
      return dec.rot;
    }
    if (k) return this.props[k] !== undefined ? this.props[k] : 0;
    // SWF GetProperty extended indices (spec table)
    if (idx===11){ // _target: full path from root
      const parts=[]; let c=this;
      while (c && c.parent){ if(c.name) parts.unshift(c.name); c=c.parent; }
      return '/' + parts.join('/');
    }
    if (idx===12) return this.totalFrames;   // _framesloaded (fully loaded)
    if (idx===13) return this.name;          // _name
    if (idx===14) return '';                 // _droptarget
    if (idx===15) return '';                 // _url
    if (idx===16) return 1;                  // _highquality
    if (idx===17) return this.props._focusrect !== undefined ? this.props._focusrect : 0;
    if (idx===18) return this.props._soundbuftime !== undefined ? this.props._soundbuftime : 0;
    if (idx===19) return this.props._quality || 'high';  // _quality
    if (idx===20) return this.player && this.player._ptr ? this.player._ptr.x : 0;
    if (idx===21) return this.player && this.player._ptr ? this.player._ptr.y : 0;
    return 0;
  }
  setProp(idx,val){
    const map={0:'_x',1:'_y',2:'_xscale',3:'_yscale',6:'_alpha',7:'_visible',10:'_rotation'};
    const k=map[idx];
    // Ruffle stage_object.rs property_coerce_to_number: for every numeric
    // display property (0..10) an Undefined/Null value, or one that coerces to
    // NaN, is ignored completely — no write, no TRANSFORMED_BY_SCRIPT.
    if ((k || idx===8 || idx===9) && (val === undefined || val === null)) return;
    if (k){
      const v=toNum(val);
      if (isNaN(v)) return;
      this.props[k]=v;
      this._asSet[k]=true;
      // Ruffle: set_x/y/rotation/scale_x/scale_y/alpha all set TRANSFORMED_BY_SCRIPT.
      // _visible does not (only the visible flag).
      if (k!=='_visible') this._xformByScript=true;
      if (k==='_xscale'||k==='_yscale'||k==='_rotation') this._setXformProp(k,v);
      return;
    }
    // _width/_height are settable in AVM1: Flash scales the object to the given size.
    if (idx===8 || idx===9){
      const b=this._localBounds();
      if (!b) return;
      const nat = (idx===8) ? (b[1]-b[0])/TWIP : (b[3]-b[2])/TWIP;
      const v=toNum(val);
      if (isNaN(v)) return;
      if (nat>0){
        if (idx===8){ this._setXformProp('_xscale', v/nat*100); this._asSet._xscale=true; }
        else { this._setXformProp('_yscale', v/nat*100); this._asSet._yscale=true; }
        this._xformByScript=true;
      }
      return;
    }
    if (idx===13){ this.name=toStr(val); return; }
    if (idx===17){ this.props._focusrect=toNum(val); return; }
    if (idx===18){ this.props._soundbuftime=toNum(val); return; }
    if (idx===19){ this.props._quality=toStr(val); return; }
  }

  // Ruffle display_object.rs: set_scale_x / set_scale_y / set_rotation.
  // The rotation, skew and the untouched scale are re-read from the matrix
  // first, then only the requested axis is written back. Because SWFv4 never
  // caches that decomposition (set_scale_rotation_cached only fires for
  // SWF >= 5), assigning the same _xscale twice in a row keeps re-deriving a
  // 180deg rotation and alternately flips and un-flips the clip.
  _setXformProp(k,v){
    const m=this.matrix;
    if (!m) return;
    const dec=matDecompose(m);
    if (k==='_xscale'){
      const rot=dec.rot*Math.PI/180;
      m[0]=Math.cos(rot)*v/100;
      m[1]=Math.sin(rot)*v/100;
    } else if (k==='_yscale'){
      const rot=(dec.rot+dec.skew)*Math.PI/180;
      m[2]=-Math.sin(rot)*v/100;
      m[3]=Math.cos(rot)*v/100;
    } else {
      const deg=v*Math.PI/180, sk=dec.skew*Math.PI/180;
      m[0]=dec.sx*Math.cos(deg);
      m[1]=dec.sx*Math.sin(deg);
      m[2]=-dec.sy*Math.sin(deg+sk);
      m[3]=dec.sy*Math.cos(deg+sk);
    }
    const d2=matDecompose(m);
    this.props._xscale=d2.sx*100;
    this.props._yscale=d2.sy*100;
    this.props._rotation=d2.rot;
  }

  // Phase 1: advance this clip's playhead and apply the frame's remove/place
  // tags; queue the frame's action list for _execTick. Children ALWAYS recurse
  // (a goto issued later in phase 2 rebuilds their display - Ruffle advances
  // the whole tree before any script runs).
  _advanceTick(){
    // Drop a queue left by a clip that was detached before its _execTick ran.
    this._qact=null;
    if (this._initialized && !this._pendingRun && this.playing
        && !this._pendingF0 && this._gotoTick!==(this.player._tick|0)){
      // A freshly placed clip has NOT run its frame-0 script yet (_pendingF0),
      // so its `stop` has not taken effect. Flash creates the instance at frame 1
      // and runs that script inside the placing frame; the playhead can only
      // advance on a later frame. Advancing here (before the queued frame-0
      // script drains) skips frame 1 outright: heisei sprite197 is placed by
      // sprite201 f4, its f0 `stop` runs one beat late, and the clip lands on
      // f1 -> mouth shape195 (open) instead of f0 -> shape194 (closed), which is
      // the "ba-teri mouth stays open" report. Gate the advance on the queue.
      let nf = this.frame+1;
      // Snapshot for a possible unwind: if an earlier clip's script stops us
      // before our queued list runs, Flash (which advances a clip only at its
      // own turn, depth order) would never have entered this frame.
      this._qactFrom = this.frame;
      this._qactKids = Object.assign({}, this.children);
      if (nf >= this.totalFrames) {
        // Flash: wrapping from last frame back to frame 1 rebuilds the display
        // list to frame 1's state (clears stale children from later frames).
        // Single-frame clip: the playhead never leaves frame 1, so there is no
        // frame entry - no script re-run and no display rebuild (Ruffle agrees;
        // re-running init every tick wipes script-set game state).
        if (this.totalFrames > 1) {
          nf = 0;
          this.frame = nf;
          this._rebuildTo(nf);
          this._qact = nf;
          // _rebuildTo stamped _built; the wrap path never flushed _sq either.
          this._qactFull = false;
        }
      } else {
        this.frame = nf;
        this._advanceFrame(nf);
      }
    }
    for (const d in this.children){
      const c=this.children[d];
      if (c instanceof Clip || c instanceof ButtonInst) c._advanceTick();
    }
  }

  // Phase 2: run this clip's queued actions, then flush goto-queued scripts
  // before recursing - Flash runs a goto's target script (and inits the clips
  // it placed) BEFORE children tick, so a child's frame-0 stop can't preempt
  // the parent script's gotoLabel. Parent's action list still precedes its
  // children's, as in the interleaved order.
  _execTick(){
    if (!this._initialized){
      this._initFirst();
    } else {
      if (this._pendingRun){
        // Safety net for gotos issued outside step() (e.g. key handlers):
        // normally Player._flushPending runs them in the issuing tick.
        this._pendingRun=false;
        this._runActions(this.frame);
      }
      this._execQueued();
    }
    if (this.player._pending.size) this.player._flushPending();
    for (const d in this.children){
      const c=this.children[d];
      if (c instanceof Clip || c instanceof ButtonInst) c._execTick();
    }
  }

  // First tick of a newly placed clip. Frame 0 runs normally. If a goto already
  // moved the clip (frame!==0) the display list was rebuilt by _rebuildTo and
  // the target frame's actions are scheduled via _pendingRun. Flash still runs
  // the clip's queued frame1 script after such a same-frame goto: gj21 sprite73
  // f0 sets the unit colour (`c`) and stop before the dir goto jumps to frame3;
  // skipping it left `c` unset and drew black shoes on right-facing units.
  // Run frame0's SCRIPT only - the display already shows the goto'd frame
  // (built by _rebuildTo / _built0); replaying frame0's place tags would
  // resurrect stale shapes (drop141_d sp110).
  _initFirst(){
    this._initialized=true;
    if (this.frame===0) this._runFrame(0);
    else {
      // Same guard as _flushF0Tree: goto already moved us; run f0's non-goto
      // work only (gj21 sprite73 needs `set c` + `stop`, not a timeline jump).
      this._f0SkipGoto=true;
      this._runActions(0);
      this._f0SkipGoto=false;
    }
  }

  _runActions(idx){
    const f=this.def.frames[idx];
    if(f){
      // StartSound is a frame *tag*, not a script: it fires on every frame entry,
      // including entries made by goto/gotoAndPlay (the SWFs put their only
      // StartSound on frames that are reached exactly that way - munou 's',
      // gj21 'b1'/'b2'). Run it before the frame's scripts so a scripted
      // stopSounds still overrides it, like Flash's tag order.
      if (f.sounds){ for (const e of f.sounds){
        const id=Array.isArray(e)?e[0]:e;
        this.player.playSound(id, Array.isArray(e)?{loop:e[1]>1, stop:!!e[2], noMultiple:!!e[3]}:null);
      } }
      if(f.actions && f.actions.length){
        const vm=new AVM1(this.player, this);
        vm.run(f.actions);
      }
    }
    // The root's action list is the end of the placing frame: flush every
    // queued frame-0 script in the tree now (see _flushF0Tree).
    if(this.player && this===this.player.root) this._flushF0Tree();
  }

  // Combined path kept for _initFirst: it runs inside the action phase, so
  // tags + actions go together there. Normal advance uses _advanceFrame (phase 1)
  // and lets _execTick run the queued list (phase 2).
  _runFrame(idx){
    if (this._advanceFrame(idx)) this._execQueued();
  }

  // Phase 1 half of _runFrame: apply the frame's tags, queue its actions.
  // Timeline order that reproduces the Ruffle reference (drop141_d root 9):
  //   1. remove
  //   2. place   - build the frame's display list first. The frame's own
  //                script address their freshly placed clips by path
  //                (root 9 `settarget2 "b"+i` reads b_i._y into by_i, and
  //                `ef` f1 writes by_i back), so they must already exist.
  //   3. actions - the frame's DoAction list. (phase 2, see _execQueued)
  //   4. flush   - each clip placed in step 2 runs its frame-0 SCRIPT now,
  //                after the parent's action list. sprite110 f0's
  //                `if (/:ac==/:acs)` must see `ac` already copied from `acs`
  //                (root 9 `ac = acs`), or it clobbers `acs` and the
  //                equipment reset (`a`) stops being deterministic.
  // Doing 3 before 2 (raw SWF tag order) leaves the display script with no
  // target and blanks the scene; doing 4 before 3 breaks the `acs` chain.
  // Step 4 is driven off the root's action list (see _runActions ->
  // _flushF0Tree) so a queue parked under an intermediate clip that step 3
  // goto'd still drains. window.__deferF0 overrides step 4's membership
  // for A/B testing.
  _advanceFrame(idx){
    const f=this.def.frames[idx];
    if (!f) return false;
    for (const depth of f.remove){ delete this.children[depth]; }
    for (const p of f.place){ this._doPlace(p); }
    this._qact = idx;
    this._qactFull = true;
    return true;
  }

  // Phase 2 half: run the queued action list, then (normal advance only) the
  // placing frame's frame-0 queue and the _built stamp - the stamp waits for
  // the actions because a goto issued here rebuilds from the pre-goto _built
  // (see _rebuildTo's fast-forward/rewind split).
  _execQueued(){
    if (this._qact==null) return;
    if (!this.playing){
      // Stopped by an earlier clip's script this tick, after phase 1 already
      // queued our advance but before our list ran. Flash processes each clip
      // at its own turn (depth order), so a clip stopped before its turn never
      // enters the new frame: drop the queued list and restore the pre-advance
      // display/state instead of running it. (uma-car collision: sprite73 f2
      // stops ../lr after lr queued f1->f2; running lr f2's `gotolabel l;
      // play` un-stopped it and the car kept sliding during the hit pause.)
      this._qact=null;
      if (this._qactKids){ this.children=this._qactKids; this._qactKids=null; }
      if (this._qactFrom!=null){
        this.frame=this._qactFrom;
        // Move records of the dropped frame mutated instance matrices in
        // place; replay 0..from to restore tag-derived fields (the snapshot
        // already preserved instance identity/state, so reuse keeps them).
        this._rebuildTo(this.frame);
        this._qactFrom=null;
      }
      // Frame-0 scripts queued by this frame's places must not run for
      // instances the unwind dropped; keep entries still in the tree
      // (wrap-frame leftovers - see _flushF0Tree's attached check).
      if (this._sq){
        const ch=this.children;
        this._sq=this._sq.filter(([c])=>{
          if (!c) return false;
          for (const d in ch){ if (ch[d]===c) return true; }
          return false;
        });
        if (!this._sq.length) this._sq=null;
      }
      return;
    }
    const idx=this._qact, full=this._qactFull;
    this._qact=null;
    this._runActions(idx);
    if (full){
      if (this._sq){
        const flush=(o)=>{ if(!o._sq) return; const q=o._sq; o._sq=null;
          for (const [c,i] of q){ if (c._pendingF0){ c._pendingF0=false; c._runActions(i); } flush(c); } };
        flush(this);
      }
      // this.children now reflects frame idx (tags of idx applied in phase 1).
      this._built = idx;
    }
  }

  // A placed clip's frame-0 script is queued on its parent (see _doPlace) and
  // runs at the end of the placing frame's ACTION LIST - i.e. after every
  // goto/play that the frame's own script issued. Flash builds the display
  // list first and runs the frame's DoAction afterwards, so a freshly placed
  // clip's frame-1 script cannot beat an explicit `play` written later in the
  // same list: thrust root 0 `settarget "c9/c/m/p"; gotolabel "rp"` + `play`
  // has to end with p STOPPED at frame 84 by p f1's own `stop`, otherwise p
  // runs on to f86, `settarget f; gotolabel ps` drags `f` to 16 and the
  // harisen covers the face (Ruffle/Adobe both render f=12).
  // The sweep is rooted at the root because an intermediate clip can be goto'd
  // (thrust root 0 gotolabels `m` to `bn`), which stops that clip's own
  // _runFrame from ever flushing the queue it holds.
  _flushF0Tree(){
    if (this._sq){
      const q=this._sq; this._sq=null;
      for (const [c,i] of q){
        if (!c) continue;
        if (c._pendingF0){
          c._pendingF0=false;
          let attached=false;
          const ch=this.children;
          for (const d in ch){ if (ch[d]===c){ attached=true; break; } }
          // Parent already goto'd this clip (frame!==0): Flash still runs the
          // queued f0 script, but its own timeline jumps must not overwrite
          // the parent's goto. drop141_d sp110 f0 ends `gotolabel t0; play`
          // and would drag m off root f8's `call r2` -> `gotolabel bn`
          // (leaf-char punyon). Non-goto f0 work (stop, acs sync) still runs:
          // thrust p f0 `stop` has to beat the list's later `play`.
          if (attached){
            if (c.frame!==0) c._f0SkipGoto=true;
            c._runActions(i);
            c._f0SkipGoto=false;
          }
        }
        if (c._flushF0Tree) c._flushF0Tree();
      }
    }
    for (const d in this.children){
      const c=this.children[d];
      if (c && c._flushF0Tree) c._flushF0Tree();
    }
  }

  _doPlace(p){
    if (p.err) return;
    let obj;
    // Flash goto semantics: a non-move place of the SAME character already present
    // at this depth keeps the existing instance (does not reset its timeline).
    if (!p.move && p.id!==undefined && this.children[p.depth] && this.children[p.depth].charId===p.id){
      return;
    }
    if (p.move && this.children[p.depth] && p.id===undefined){
      obj=this.children[p.depth];
    } else {
      // A move/modify record on an empty depth is a no-op in Flash (nothing to
      // modify); never fabricate an unnamed placeholder instance.
      if (p.move && p.id===undefined && !this.children[p.depth]) return;
      // A move+character record is Ruffle's PlaceObjectAction::Replace:
      // replace_with + apply_place_object on the object already at this depth.
      // apply_place_object only writes the fields the tag carries, so the
      // replacement inherits the previous instance's matrix/cxform/ratio when
      // the tag omits them. gj21 sprite136 f23 swaps shape25 for shape26 at
      // depth 25 with no matrix at all: identity placement dropped a black
      // square at the clip origin, while Flash keeps f22's off-screen transform
      // (gray at 4065,2170 twips, below the 266px canvas) and shows nothing.
      const prev = (p.move && p.id!==undefined) ? this.children[p.depth] : null;
      // create new
      if (p.id!==undefined && this.player.sprites[p.id]){
        obj=new Clip(this.player, this.player.sprites[p.id], this, p.name||'');
        // Bird (37) / forest wolf (258): first turn reads bare `dir` via scope walk.
        // Without an own falsy dir they pick up root.dir (set by walking) and lock
        // the moonwalk phase (wrong facing). Seed dir=0 so first turn is falsy
        // → CORRECT phase (dir=1 ↔ mat0=-1) which the toggle frame then maintains.
        if (p.id===37 || p.id===258) obj.vars.dir=0;
      } else if (p.id!==undefined && this.player.shapes[p.id]){
        obj=new ShapeInst(this.player.shapes[p.id]);
        obj.parent=this;
      } else if (p.id!==undefined && this.player.edittexts[p.id]){
        obj=new TextInst(this.player.edittexts[p.id], this);
      } else if (p.id!==undefined && this.player.texts[p.id]){
        obj=new StaticText(this.player.texts[p.id], this);
      } else if (p.id!==undefined && this.player.buttons[p.id]){
        obj=new ButtonInst(this.player, this.player.buttons[p.id], this);
      } else {
        obj=new ShapeInst(null);
      }
      if (obj) obj.charId=p.id;
      this.children[p.depth]=obj;
      // Ruffle apply_place_object (display_object.rs:2597): name, clip_depth and
      // clip_actions are only set on initial placement and are never modified by
      // later PlaceObject tags. Set clipDepth here, on creation only.
      if (obj && p.clipDepth!==undefined) obj.clipDepth=p.clipDepth;
      if (obj && prev){
        if (prev._xformByScript){
          // Same instance in Flash: a script transform survives the replace and
          // suppresses every tag field (apply_place_object's guard).
          obj._xformByScript = true;
          if (prev.props && obj.props){ obj.props = prev.props; obj._asSet = prev._asSet; }
          if (prev.matrix) obj.matrix = prev.matrix.slice();
          if (prev.cxform) obj.cxform = prev.cxform;
          if (prev.ratio !== undefined) obj.ratio = prev.ratio;
        } else {
          if (!p.matrix && prev.matrix) obj.matrix = prev.matrix.slice();
          if (!p.cxform && prev.cxform) obj.cxform = prev.cxform;
          if (p.ratio === undefined && prev.ratio !== undefined) obj.ratio = prev.ratio;
        }
      }
    }
    if (p.name!==undefined && obj) obj.name=p.name;
    // Ruffle apply_place_object: matrix/cxform/ratio only apply when the instance
    // has not been transformed by script (name/clipDepth handled at creation).
    if (obj && obj._xformByScript){
      // keep AS matrix/props
    } else {
      if (p.matrix) obj.matrix=p.matrix.slice();
      if (p.cxform) obj.cxform=p.cxform;
      if (obj && p.ratio!==undefined) obj.ratio=p.ratio;
      if (obj && obj.props){
        // sync _x/_y from matrix translate unless AS has set them (sticky)
        if(!obj._asSet || !obj._asSet._x) obj.props._x=obj.matrix[4]/TWIP;
        if(!obj._asSet || !obj._asSet._y) obj.props._y=obj.matrix[5]/TWIP;
        // A place tag with a matrix fully defines scale/rotation for instances
        // never transformed by script. Clear any prior AS-set scale/rot (they
        // would otherwise stick forever: Flash has no +100 unflip — re-placement
        // IS the reset) and sync props from the new matrix.
        if (p.matrix){
          if (obj._asSet){
            delete obj._asSet._xscale; delete obj._asSet._yscale; delete obj._asSet._rotation;
          }
          const dec=matDecompose(obj.matrix);
          obj.props._xscale=dec.sx*100;
          obj.props._yscale=dec.sy*100;
          obj.props._rotation=dec.rot;
        }
      }
    }
    // Flash initializes a newly placed sprite's frame1 display state immediately,
    // so scripted paths issued in the same frame (settarget "a/b/c") resolve.
    // The frame0 SCRIPT is queued: it runs right after the placing frame's own
    // action list (see _runFrame / _flushF0Tree) and never before it, so a goto
    // written in that list cannot drag the clip back to f0's own jump.
    // sprite110 `m` f0 needs the later timing - it reads root 9's `ac = acs`
    // (a139-a142), and running it at place time clobbers `/:acs` so the
    // equipment frame `a` never settles.
    // window.__deferF0 = 'none' | 'all' | charId[] | function(charId) selects;
    // 'all' (default) is the model that matches both the Ruffle reference
    // (140 samples, 0 hits at f101/f102) and `a` settling at 6.
    if (obj instanceof Clip && !obj._initialized && !obj._built0){
      obj._built0 = true;
      const f0 = obj.def.frames && obj.def.frames[0];
      if (f0){
        for (const depth of (f0.remove||[])) delete obj.children[depth];
        for (const p2 of (f0.place||[])) obj._doPlace(p2);
        obj._built = 0;
      }
      if (!obj._initialized){
        obj._initialized = true;
        // Display already built by _built0; run SCRIPT only (not _runFrame places).
        // Queued so the parent frame's own action list finishes first - see _runFrame.
        const dsel = (typeof window!=='undefined') ? window.__deferF0 : undefined;
        const defer = dsel instanceof Function ? !!dsel(obj.charId)
          : dsel==='none' ? false : dsel==='all' || dsel===undefined
          ? true : Array.isArray(dsel) && dsel.indexOf(obj.charId)>=0;
        if (defer){ obj._pendingF0 = true; (this._sq=this._sq||[]).push([obj,0]);
          this.player._sqAny = true; }
        else obj._runActions(0);
      }
    }
  }

  // A goto marks the playhead as "arrived this tick". The clip must still show
  // the target frame for a full tick: Flash never advances a clip in the same
  // tick an ancestor's action jumped it there. Without this, the target frame is
  // displayed for zero ticks - heisei sprite369 (the eye) is goto'd to label 'b'
  // (f26, closed) by sprite370 f26, advances to f27 in the same tick, and the
  // blink renders the opening frame only: the reference shows a distinct
  // closed-eye state we never draw ("瞬きが2フレーム以降キャンセルされたように
  // 見える"). _pendingRun cannot serve as this gate: Player._flushPending (run
  // before children tick) clears it while running the target frame's script.
  // _qact: the goto supersedes the frame queued by phase 1 - the target frame's
  // script runs via _pendingRun instead (two-phase tick).
  _markGoto(){ this._qact=null; this._pendingRun=true; this._gotoTick=this.player._tick|0; this.player._markPending(this); }

  gotoFrame(n, play){
    if (this._f0SkipGoto) return;
    const target=Math.max(0,Math.min(n,this.totalFrames-1));
    const changed = target !== this.frame;
    this.frame=target;
    this._rebuildTo(this.frame);
    if (changed) this._markGoto();
    // AVM1 GotoFrame/GoToLabel jump without touching the playhead; authors write
    // explicit stop/play after the goto when they mean to change it (e.g. frame0
    // `stop` scripts). `play` parameter overrides when provided (internal use).
    if (play!==undefined) this.playing = play;
  }
  gotoLabel(label, play){
    if (this._f0SkipGoto) return;
    const idx=this.labelMap[label];
    if (idx!==undefined){
      const changed = idx !== this.frame;
      this.frame=idx; this._rebuildTo(idx);
      if (changed) this._markGoto();
      // preserve playhead state (see gotoFrame)
      if (play!==undefined) this.playing = play;
    }
  }
  gotoFrameExpr(spec, play){
    // AVM1 GotoFrame2 operand resolution (Ruffle movie_clip::goto_frame): the operand is
    // first split at the right-most ':' or '.' into [target path] + [frame number or
    // label]; the path may retarget the goto at a different clip. A path that resolves to
    // nothing, a label that does not exist, or a frame number <= 0 are all no-ops: Flash
    // leaves both the playhead and the play state untouched ("Gotoing <= 0 has no
    // effect"), so the clip keeps running exactly where it was.
    let clip=this;
    let label=toStr(spec);
    let sep=-1;
    for (let i=label.length-1;i>=0;i--){ const c=label.charCodeAt(i); if (c===58||c===46){ sep=i; break; } }
    if (sep>=0){
      clip=this.resolveTarget(label.slice(0,sep));
      if (!clip) return;
      label=label.slice(sep+1);
    }
    let target=-1;
    if (clip.labelMap[label]!==undefined) target=clip.labelMap[label];
    else if (/^[+-]?\d+$/.test(label)){
      const n=parseInt(label,10);
      if (n>=1) target=Math.min(n-1,clip.totalFrames-1);
    }
    if(target<0) return;
    if (clip._f0SkipGoto) return;
    const changed = target !== clip.frame;
    clip.frame=target; clip._rebuildTo(clip.frame);
    if (changed) clip._markGoto();
    if (play!==undefined) clip.playing=play;
  }
  // Flash goto semantics: after gotoAndStop/Play(n) the display list shows the
  // cumulative result of applying every place/remove tag from frame 0..n, not
  // just frame n's own tags. Actions still only run for the target frame.
  // Instances that stay at the same depth with the same characterId across the
  // jump are reused so their internal timelines are not reset.
  _rebuildTo(idx){
    const prev=this.children;
    // Reuse must not resurrect an instance that a RemoveObject destroyed while
    // replaying frames 0..idx. Flash removes the object, so a later PlaceObject
    // at that depth builds a NEW instance (Ruffle run_goto: the remove drops the
    // child, then the Place arm calls instantiate_child, which reads clip_depth
    // from the tag). Checking `prev` alone kept the pre-goto object alive with
    // its stale clipDepth/name/timeline: bj sprite23 f1 removes depth1 and
    // re-places it with clipDepth 3, but the surviving instance still carried
    // clipDepth 4, so the eyelid stayed inside the mask range and the closed
    // eye rendered as an empty face.
    // Frame whose tags this.children already reflects (see _built). Ruffle's
    // run_goto splits here: a fast-forward replays only the delta after that
    // frame and its RemoveObject destroys the child immediately, while a rewind
    // re-reads from frame 0, aggregates the tags and keeps children that
    // survive_rewind. Only removes inside the fast-forward delta may therefore
    // invalidate the reuse candidate: a remove at or before `from` was already
    // applied while the timeline played, and re-destroying it would rebuild the
    // instance on every goto (mel-menu sprite79 rewinds 3->2, its f2
    // remove+place of depth1 cid78 would otherwise reset sprite78's timeline,
    // while Ruffle keeps the child because survives_rewind matches the id).
    // bj sprite23 goto 0->1 is the other side: f1's RemoveObject sits inside the
    // delta, so the PlaceObject that follows instantiates a new clip and picks
    // up clipDepth 3 from the tag instead of resurrecting the stale clipDepth 4.
    const from=this._built|0;
    const alive={};
    for(const d in prev) alive[d]=prev[d];
    this.children={};
    for(let i=0;i<=idx;i++){
      const f=this.def.frames[i];
      if(!f) continue;
      for(const depth of f.remove){
        delete this.children[depth];
        if(i>from) delete alive[depth];
      }
      for(const p of f.place){
        let reused=false;
        if(!p.err && p.id!==undefined && alive[p.depth] && alive[p.depth].charId===p.id){
          this.children[p.depth]=alive[p.depth];
          reused=true;
        } else {
          this._doPlace(p);
        }
        const obj=this.children[p.depth];
        if(obj){
          if(p.name!==undefined) obj.name=p.name;
          // Ruffle apply_place_object on goto-reuse: if AS transformed the
          // instance, PlaceObject matrix/cxform are ignored entirely.
          if (obj._xformByScript){
            // keep AS matrix/props/cxform
          } else {
            if(p.matrix) obj.matrix=p.matrix.slice();
            // A place tag fully defines the instance's colour transform; an absent
            // cxform means identity, not "keep the previous one". Replaying the tag
            // stream on a goto must therefore clear transforms set by earlier frames.
            // (Flash place-movieclip/place-shape semantics, not game-specific.)
            obj.cxform = p.cxform || null;
            // Same rule as cxform above: an absent field is the DEFAULT, not the
            // previous frame's value. Only a Move record leaves it unchanged.
            // catalina sprite221 (the menu bars) is a morph shape whose ratio is
            // the blue->pink tween: f1 sets ratio 28672 and f0 carries no ratio
            // field, so rapid [2] presses that goto 0 from f1 left the bar stuck
            // at the 43.75% blend (120,133,209) instead of snapping back to the
            // unselected blue (15,117,253). Flash/Ruffle both snap back.
            if(p.ratio!==undefined) obj.ratio=p.ratio;
            else if(!p.move) obj.ratio=0;
            // Sync _x/_y from matrix unless AS has explicitly set them (sticky).
            if(obj.props && obj.matrix){
              if(!obj._asSet || !obj._asSet._x) obj.props._x=obj.matrix[4]/TWIP;
              if(!obj._asSet || !obj._asSet._y) obj.props._y=obj.matrix[5]/TWIP;
              // Same as _doPlace: a place matrix owns scale/rotation for
              // non-script-transformed instances. Drop stale AS-set flags so
              // goto-replay cannot resurrect an old flip.
              if (p.matrix){
                if (obj._asSet){
                  delete obj._asSet._xscale; delete obj._asSet._yscale; delete obj._asSet._rotation;
                }
                const dec=matDecompose(obj.matrix);
                obj.props._xscale=dec.sx*100;
                obj.props._yscale=dec.sy*100;
                obj.props._rotation=dec.rot;
              }
            }
          }
        }
      }
    }
    // Script-created instances (duplicateMovieClip / clonesprite) live outside the
    // tag timeline (depth+16384) and survive gotos in Flash/Ruffle: only the tag
    // display list is rebuilt, dynamic children stay put. They are re-attached
    // after the rebuild unless a tag already claimed that depth.
    for(const d in prev){
      const c=prev[d];
      if(c && c._byScript && !this.children[d]) this.children[d]=c;
    }
    this._built = idx;
    // NOTE: a scripted goto must not execute the target frame's actions here;
    // that is deferred to the next tick via _pendingRun (see _execTick).
  }

  // Effective matrix: the placement matrix already carries scale/rotation
  // (AS writes go straight into it via _setXformProp, exactly like Ruffle's
  // single-matrix model), so only the translation is overlaid from props.
  effMatrix(){
    let m=this.matrix.slice();
    m[4]=this.props._x*TWIP;
    m[5]=this.props._y*TWIP;
    return m;
  }

  render(ctx, pcx, opts){
    if (this.props._visible===0) return;
    ctx.save();
    const m=this.effMatrix();
    ctx.transform(m[0],m[1],m[2],m[3],m[4]/TWIP,m[5]/TWIP);
    const cx=combineCx(pcx, this.cxform, this.props._alpha);
    // depth order: numeric depths sorted asc; text keys after
    const depths=Object.keys(this.children).sort(depthSort);
    let i=0;
    while(i<depths.length){
      const d=depths[i];
      const c=this.children[d];
      const cd=(c && c.clipDepth!==undefined && c.clipDepth!==null) ? +c.clipDepth : 0;
      if (cd>0 && +d<=cd && this._maskEligible(c)){
        // mask at depth d; collect numeric depths in (d, cd] as the masked range
        const range=[];
        let j=i+1;
        while(j<depths.length){
          const dd=depths[j];
          if (dd.charAt(0)==='t') break;          // text depths are a separate space
          if (+dd>+cd) break;
          range.push(dd); j++;
        }
        this._renderMasked(ctx, cx, c, range, 0, opts);
        i=j; continue;
      }
      if (c.render) c.render(ctx, cx, opts);
      i++;
    }
    ctx.restore();
  }

  // Ruffle allow_as_mask: EditText never masks; clips/buttons mask only when
  // they have content; shapes always can.
  _maskEligible(c){
    if (!c) return false;
    if (c instanceof TextInst) return false;
    if (c instanceof Clip) return Object.keys(c.children).length>0;
    if (c instanceof ButtonInst) return Object.keys(c._rec||{}).length>0;
    return true;
  }

  // Render `range` children into an offscreen canvas, punch them with the mask
  // shape (destination-in), then composite the result back. The mask shape
  // itself never appears in the output (SWF clip semantics).
  //
  // The mask must be rasterised into its own layer first: `destination-in` is
  // applied per draw op, so painting a fill *and* a stroke straight onto the
  // content would keep the fill (alpha 1 outside -> erase) and then keep only
  // the stroke band (alpha 0 outside -> erase again), leaving a bare ring.
  // Flash uses only the mask symbol's FILLS as the mask (strokes excluded) --
  // verified against Adobe FP on ymh: a stroke-inflated mask leaks iris blue
  // into the sclera/lash gap where GT shows none (task_memo ymh entry).
  // Inherited color transform for the mask raster: the parent's alpha already
  // rides on the content layer (renderRange uses pcx), so applying it again on
  // the mask would square it at the destination-in punch. Flash/Ruffle keep the
  // parent alpha exactly once on the masked result.
  _renderMasked(ctx, pcx, maskObj, range, recDepth, opts){
    const renderRange=(target)=>{
      for (const d of range){ const c=this.children[d]; if (c && c.render) c.render(target, pcx, opts); }
    };
    // invisible mask -> mask disabled, children draw normally
    if (maskObj.props && maskObj.props._visible===0){ renderRange(ctx); return; }
    const player=this.player;
    // Two pools: content layer + mask layer (8 levels of nesting each).
    const take=(pool)=>{
      for(let k=0;k<8;k++){
        if (!pool[k]) pool[k]=document.createElement('canvas');
        if (!pool[k].__busy) return pool[k];
      }
      return document.createElement('canvas');   // pool exhausted: throwaway
    };
    player._maskPool=player._maskPool||[];
    player._maskShapePool=player._maskShapePool||[];
    const cv=take(player._maskPool), mv=take(player._maskShapePool);
    const cw=ctx.canvas.width, ch=ctx.canvas.height;
    if (cv.width!==cw || cv.height!==ch){ cv.width=cw; cv.height=ch; }
    if (mv.width!==cw || mv.height!==ch){ mv.width=cw; mv.height=ch; }
    const t=ctx.getTransform ? ctx.getTransform() : null;
    const setup=(c)=>{
      c.setTransform(1,0,0,1,0,0);
      c.imageSmoothingEnabled=false;   // bitmap fills inside masks stay crisp too
      c.clearRect(0,0,cw,ch);
      if (t) c.setTransform(t); else c.transform(1,0,0,1,0,0);
    };
    // 1) rasterise the mask shape alone onto its own layer (source-over)
    const m2=mv.getContext('2d'); setup(m2);
    // 2) render the masked children onto the content layer
    const c2=cv.getContext('2d'); setup(c2);
    // Both layers stay busy until the composite is done: a nested _renderMasked
    // reached from renderRange must not take (and clear) either canvas.
    mv.__busy=true; cv.__busy=true;
    try{
      maskObj.render(m2, MASK_CX, {fillsOnly:true});
      renderRange(c2);
      c2.setTransform(1,0,0,1,0,0);
      c2.globalCompositeOperation='destination-in';
      c2.drawImage(mv,0,0);
      c2.globalCompositeOperation='source-over';
    } finally {
      cv.__busy=false; mv.__busy=false;
    }
    ctx.save();
    ctx.setTransform(1,0,0,1,0,0);
    ctx.drawImage(cv,0,0);
    ctx.restore();
  }
}

function depthSort(a,b){
  const na=(''+a).charAt(0)==='t', nb=(''+b).charAt(0)==='t';
  if (na&&!nb) return 1;
  if (nb&&!na) return -1;
  if (na&&nb) return (+(''+a).slice(1))-(+(''+b).slice(1));
  return (+a)-(+b);
}

// Identity inherited cx used when rasterising a clip mask (see _renderMasked).
const MASK_CX={mul:[256,256,256,256],add:[0,0,0,0]};
function combineCx(parent, own, alphaPct){
  let mul=parent.mul.slice(), add=parent.add.slice();
  if (own){
    for (let i=0;i<4;i++){
      add[i]=add[i]+parent.mul[i]*own.add[i]/256;
      mul[i]=mul[i]*own.mul[i]/256;
    }
  }
  if (alphaPct!==undefined && alphaPct<100){ mul[3]=mul[3]*alphaPct/100; }
  return {mul,add};
}

// ---------- matrix helpers (pixel space: translation in px = twip/TWIP) ----------
function matPx(m){ return [m[0],m[1],m[2],m[3],m[4]/TWIP,m[5]/TWIP]; }
// Decompose a 2x3 matrix into signed scale + rotation (degrees). Axis-aligned
// (b=c=0) takes the direct diagonal signs so a mirrored place tag reads as a
// negative scale. General matrices use QR-style extraction: rotation from the
// Ruffle display_object.rs cache_scale_rotation(): scale is the axis length
// (always >= 0), rotation is atan2(b, a), skew is the gap between the two
// axis rotations. A horizontal flip therefore decomposes to sx=100,
// rot=180 — never to a negative scale.
function matDecompose(m){
  const a=m[0], b=m[1], c=m[2], d=m[3];
  const rot=Math.atan2(b,a);
  const rotY=Math.atan2(-c,d);
  return {
    sx:Math.sqrt(a*a+b*b),
    sy:Math.sqrt(c*c+d*d),
    rot:rot*180/Math.PI,
    skew:(rotY-rot)*180/Math.PI
  };
}
function mmul(A,B){
  return [A[0]*B[0]+A[2]*B[1], A[1]*B[0]+A[3]*B[1],
          A[0]*B[2]+A[2]*B[3], A[1]*B[2]+A[3]*B[3],
          A[0]*B[4]+A[2]*B[5]+A[4], A[1]*B[4]+A[3]*B[5]+A[5]];
}
function minv(m){
  const det=m[0]*m[3]-m[1]*m[2];
  if (!det) return [1,0,0,1,0,0];
  const id=1/det;
  return [m[3]*id, -m[1]*id, -m[2]*id, m[0]*id, (m[2]*m[5]-m[3]*m[4])*id, (m[1]*m[4]-m[0]*m[5])*id];
}
function mpt(m,x,y){ return [m[0]*x+m[2]*y+m[4], m[1]*x+m[3]*y+m[5]]; }
function xformBounds(m, b){
  // b is [minx,maxx,miny,maxy] in TWIP; result is the AABB of the transformed
  // corners in the same layout (TWIP).
  const M=matPx(m);
  const x0=b[0]/TWIP, x1=b[1]/TWIP, y0=b[2]/TWIP, y1=b[3]/TWIP;
  const p1=mpt(M, x0, y0), p2=mpt(M, x1, y0), p3=mpt(M, x0, y1), p4=mpt(M, x1, y1);
  const xs=[p1[0],p2[0],p3[0],p4[0]], ys=[p1[1],p2[1],p3[1],p4[1]];
  return [Math.min.apply(null,xs)*TWIP, Math.max.apply(null,xs)*TWIP,
          Math.min.apply(null,ys)*TWIP, Math.max.apply(null,ys)*TWIP];
}
// point (px,py in shape pixel space) inside shape fills? even-odd over flattened subpaths
function shapeHit(sh, px, py){
  const x=px*TWIP, y=py*TWIP;
  if (sh.bounds){
    if (x<sh.bounds[0]||x>sh.bounds[1]||y<sh.bounds[2]||y>sh.bounds[3]) return false;
  }
  let subpaths=[];
  for (const f of (sh.fills||[])) subpaths=subpaths.concat(f.subpaths||[]);
  if (!subpaths.length) return true;   // stroke-only shapes: bbox test above
  if (polyInside(subpaths, x, y)) return true;
  // Flash hitTest counts points on the outline (incl. exact edges). The
  // even-odd ray cast misses those (ray runs along a vertical edge, or the
  // point sits on the boundary where crossings cancel). Probe epsilon around.
  const E=0.01*TWIP;
  return polyInside(subpaths, x-E, y) || polyInside(subpaths, x+E, y) ||
         polyInside(subpaths, x, y-E) || polyInside(subpaths, x, y+E);
}
function polyInside(subpaths, x, y){
  let inside=false;
  for (const sp of subpaths){
    const pts=[];
    for (const c of sp){
      if (c[0]==='M' || c[0]==='L'){ pts.push([c[1],c[2]]); }
      else if (c[0]==='Q'){
        const p0=pts.length?pts[pts.length-1]:[c[1],c[2]];
        for (let i=1;i<=8;i++){
          const t=i/8, it=1-t;
          pts.push([it*it*p0[0]+2*it*t*c[1]+t*t*c[3], it*it*p0[1]+2*it*t*c[2]+t*t*c[4]]);
        }
      }
    }
    if (pts.length<3) continue;
    for (let i=0, j=pts.length-1; i<pts.length; j=i++){
      const xi=pts[i][0], yi=pts[i][1], xj=pts[j][0], yj=pts[j][1];
      if (((yi>y)!==(yj>y)) && (x < (xj-xi)*(y-yi)/(yj-yi)+xi)) inside=!inside;
    }
  }
  return inside;
}

// ---------- ShapeInst (incl. DefineMorphShape) ----------
function parseCol(c){
  if(c[0]==='#') return [parseInt(c.slice(1,3),16),parseInt(c.slice(3,5),16),parseInt(c.slice(5,7),16),1];
  const m=c.match(/[\d.]+/g); return [+m[0],+m[1],+m[2],m[3]!==undefined?+m[3]:1];
}
function lerpCol(a,b,t){
  const A=parseCol(a),B=parseCol(b);
  const r=Math.round(A[0]+(B[0]-A[0])*t), g=Math.round(A[1]+(B[1]-A[1])*t), bl=Math.round(A[2]+(B[2]-A[2])*t);
  const al=A[3]+(B[3]-A[3])*t;
  if(al>=1) return '#'+[r,g,bl].map(v=>v.toString(16).padStart(2,'0')).join('');
  return `rgba(${r},${g},${bl},${+al.toFixed(3)})`;
}
function lerpSubpaths(A,B,t){
  if(!A||!B||A.length!==B.length) return null;
  const out=[];
  for(let i=0;i<A.length;i++){
    const a=A[i],b=B[i];
    if(a[0]!==b[0]||a.length!==b.length) return null;
    const c=[a[0]];
    for(let k=1;k<a.length;k++) c.push(a[k]+(b[k]-a[k])*t);
    out.push(c);
  }
  return out;
}
function _morphGroup(a,b,t,lerpOne){
  const sp=[];
  let ok=a.subpaths.length===b.subpaths.length;
  if(ok) for(let j=0;j<a.subpaths.length;j++){
    const s=lerpSubpaths(a.subpaths[j],b.subpaths[j],t);
    if(!s){ ok=false; break; }
    sp.push(s);
  }
  if(!ok) return null;
  return lerpOne(a,b,sp,t);
}
function morphShape(sh,ratio){
  const A=sh.start,B=sh.end;
  let t=ratio/65535; if(!(t>0))t=0; if(t>1)t=1;
  if(t===0) return A;
  if(t===1) return B;
  const fills=[];
  for(let i=0;i<A.fills.length;i++){
    const a=A.fills[i], b=B.fills[i];
    if(!b){ fills.push(a); continue; }
    const g=_morphGroup(a,b,t,(a,b,sp)=>{
      const f={kind:a.kind, subpaths:sp};
      if(a.kind==='solid'&&b.kind==='solid') f.color=lerpCol(a.color,b.color,t);
      else if(a.stops&&b.stops){
        f.matrix=a.matrix;
        f.stops=a.stops.map((s,k)=>[s[0], b.stops[k]?lerpCol(s[1],b.stops[k][1],t):s[1]]);
      } else f.color=a.color;
      return f;
    });
    fills.push(g || (t<0.5?a:b));
  }
  const strokes=[];
  for(let i=0;i<A.strokes.length;i++){
    const a=A.strokes[i], b=B.strokes[i];
    if(!b){ strokes.push(a); continue; }
    const g=_morphGroup(a,b,t,(a,b,sp)=>({
      width:a.width+(b.width-a.width)*t,
      color:lerpCol(a.color,b.color,t),
      subpaths:sp,
    }));
    strokes.push(g || (t<0.5?a:b));
  }
  return {fills,strokes};
}

class ShapeInst {
  constructor(shape){ this.shape=shape; this.matrix=[1,0,0,1,0,0]; this.cxform=null; this.ratio=0;
    this.props={_x:0,_y:0,_xscale:100,_yscale:100,_alpha:100,_visible:1,_rotation:0}; this.name=''; }
  // Same contract as Clip._localBounds: [x0,x1,y0,y1] in TWIP, local space.
  // Without this every shape was skipped by Clip._localBounds, so leaf sprites
  // fell back to _charBounds (the union of ALL frames) and _height could never
  // shrink with the current pose -- which is what wm's y-test needs.
  _localBounds(){ return (this.shape && this.shape.bounds) ? this.shape.bounds : null; }
  render(ctx,pcx,opts){
    if (!this.shape || this.props._visible===0) return;
    ctx.save();
    const m=this.matrix;
    ctx.transform(m[0],m[1],m[2],m[3],m[4]/TWIP,m[5]/TWIP);
    const cx=combineCx(pcx,this.cxform,this.props._alpha);
    drawShape(ctx, this.shape.morph ? morphShape(this.shape, this.ratio||0) : this.shape, cx, opts);
    ctx.restore();
  }
}

function applyCx(color,cx){
  // color is '#rrggbb' or 'rgba(...)'
  let r,g,b,a=1;
  if (color[0]==='#'){ r=parseInt(color.slice(1,3),16); g=parseInt(color.slice(3,5),16); b=parseInt(color.slice(5,7),16); }
  else { const m=color.match(/[\d.]+/g); r=+m[0];g=+m[1];b=+m[2];a=m[3]!==undefined?+m[3]:1; }
  r=Math.max(0,Math.min(255,(r*cx.mul[0]/256)+cx.add[0]));
  g=Math.max(0,Math.min(255,(g*cx.mul[1]/256)+cx.add[1]));
  b=Math.max(0,Math.min(255,(b*cx.mul[2]/256)+cx.add[2]));
  a=Math.max(0,Math.min(1,(a*cx.mul[3]/256)+cx.add[3]/256));
  return `rgba(${r|0},${g|0},${b|0},${a})`;
}

function pathFor(ctx, subpaths){
  ctx.beginPath();
  for (const sp of subpaths){
    for (const c of sp){
      if (c[0]==='M') ctx.moveTo(c[1]/TWIP,c[2]/TWIP);
      else if (c[0]==='L') ctx.lineTo(c[1]/TWIP,c[2]/TWIP);
      else ctx.quadraticCurveTo(c[1]/TWIP,c[2]/TWIP,c[3]/TWIP,c[4]/TWIP);
    }
    ctx.closePath();
  }
}

// Bitmap fills must honour the same color transform as solid/gradient fills
// (Flash cxform applies to every fill style). Canvas patterns cannot be tinted
// inline, so bake the transform into an offscreen copy, cached per
// (bitmapId, mul, add). Identity cx keeps the original image (no work).
const BM_TINT_CACHE={};
function tintBitmap(img,cx){
  try{
    const c=document.createElement('canvas');
    c.width=img.naturalWidth||img.width; c.height=img.naturalHeight||img.height;
    const g=c.getContext('2d');
    g.drawImage(img,0,0);
    const id=g.getImageData(0,0,c.width,c.height), d=id.data;
    const m0=cx.mul[0],m1=cx.mul[1],m2=cx.mul[2],m3=cx.mul[3];
    const a0=cx.add[0],a1=cx.add[1],a2=cx.add[2],a3=cx.add[3];
    for (let i=0;i<d.length;i+=4){
      let v=d[i]*m0/256+a0;   d[i]  =v<0?0:v>255?255:v;
      v=d[i+1]*m1/256+a1;     d[i+1]=v<0?0:v>255?255:v;
      v=d[i+2]*m2/256+a2;     d[i+2]=v<0?0:v>255?255:v;
      v=d[i+3]*m3/256+a3;     d[i+3]=v<0?0:v>255?255:v;
    }
    g.putImageData(id,0,0);
    return c;
  }catch(e){ return img; }   // tainted canvas etc: fall back to untinted
}
function bitmapFill(ctx,f,cx){
  const img=BITMAP_IMG[f.bitmapId];
  if (img && ctx.createPattern){
    let src=img;
    if (cx && !(cx.mul[0]===256&&cx.mul[1]===256&&cx.mul[2]===256&&cx.mul[3]===256&&
                cx.add[0]===0&&cx.add[1]===0&&cx.add[2]===0&&cx.add[3]===0)){
      const key=f.bitmapId+'|'+cx.mul.join(',')+'|'+cx.add.join(',');
      src=BM_TINT_CACHE[key];
      if (src===undefined){ src=tintBitmap(img,cx); BM_TINT_CACHE[key]=src; }
    }
    const pat=ctx.createPattern(src,'repeat');
    if (pat){
      // FillStyle.bitmap matrix maps texture pixels -> shape twips space;
      // current ctx space is shape px, so scale the matrix by 1/TWIP.
      if (pat.setTransform && f.matrix){
        const m=f.matrix;
        pat.setTransform(new DOMMatrix([m[0]/TWIP,m[1]/TWIP,m[2]/TWIP,m[3]/TWIP,m[4]/TWIP,m[5]/TWIP]));
      }
      return pat;
    }
  }
  return applyCx(f.color||'#888888',cx);
}

function drawShape(ctx,shape,cx,opts){
  // Paint order comes from the extract's draw list: per NewStyles layer,
  // fills (style-index order) first, then strokes (style-index order).
  // This matches Adobe FP (verified by direct synth captures: hairline and
  // fat strokes both paint over fills) and Ruffle's flush_layer.
  // window.__ff=1 forces fills-then-strokes regardless of the draw list (A/B).
  // opts.fillsOnly: mask rasters skip strokes entirely (Flash mask semantics).
  const fillsOnly=!!(opts && opts.fillsOnly);
  if (shape.draw && shape.draw.length){
    let list=shape.draw;
    if (window.__ff){
      const fills=[], strokes=[];
      for (const d of shape.draw){
        if (d.t==='f') fills.push(d); else strokes.push(d);
      }
      list=fills.concat(strokes);
    }
    for (const d of list){
      if (d.t==='f'){
        const f=shape.fills[d.i]; if(!f) continue;
        paintFill(ctx,f,cx);
      } else {
        if (fillsOnly) continue;
        const s=shape.strokes[d.i]; if(!s) continue;
        drawStroke(ctx,s,cx);
      }
    }
    return;
  }
  // fallback: strokes then fills
  if (!fillsOnly){
    for (const s of shape.strokes) drawStroke(ctx,s,cx);
  }
  for (const f of shape.fills) paintFill(ctx,f,cx);
}

function drawStroke(ctx,s,cx){
  const t=ctx.getTransform();
  const ax=Math.abs(t.a+t.c), ay=Math.abs(t.b+t.d);
  const acc=Math.sqrt((ax*ax+ay*ay)/2);
  const uw=s.width/TWIP;
  const floor=acc>1e-6 ? 1/acc : 1;
  ctx.strokeStyle=applyCx(s.color,cx);
  ctx.lineCap='round'; ctx.lineJoin='round';
  if (uw>=floor){
    ctx.beginPath();
    for (const sp of s.subpaths){
      for (const c of sp){
        if (c[0]==='M') ctx.moveTo(c[1]/TWIP,c[2]/TWIP);
        else if (c[0]==='L') ctx.lineTo(c[1]/TWIP,c[2]/TWIP);
        else ctx.quadraticCurveTo(c[1]/TWIP,c[2]/TWIP,c[3]/TWIP,c[4]/TWIP);
      }
    }
    ctx.lineWidth=uw;
    ctx.stroke();
    return;
  }
  // Thin stroke: Flash keeps a minimum thickness of 1 device pixel and snaps
  // the line band to the pixel grid on the axis perpendicular to the segment
  // (start = ceil(center - width/2)); the tangential extent stays subpixel.
  ctx.save();
  ctx.setTransform(1,0,0,1,0,0);
  thinStroke(ctx,s,t,uw);
  ctx.restore();
}

function thinStroke(ctx,s,t,uw){
  const devX=(x,y)=>t.a*x+t.c*y+t.e;
  const devY=(x,y)=>t.b*x+t.d*y+t.f;
  // natural device thickness for a user-space segment direction (dx,dy)
  const perpW=(dx,dy)=>{
    const len=Math.hypot(dx,dy);
    if (!(len>1e-9)) return Math.max(1,uw*Math.hypot(t.a,t.b));
    const mx=-dy/len, my=dx/len;
    return Math.max(1,uw*Math.hypot(t.a*mx+t.c*my,t.b*mx+t.d*my));
  };
  const snap=(c,w)=>Math.ceil(c-w/2)+w/2;
  let runType=0, runPerp=0, runAlong=[], runW=1;
  const flush=()=>{
    if (runAlong.length>1){
      ctx.lineWidth=runW;
      ctx.beginPath();
      if (runType===1){ // horizontal: snap y
        const y=snap(runPerp,runW);
        ctx.moveTo(runAlong[0],y);
        for (let i=1;i<runAlong.length;i++) ctx.lineTo(runAlong[i],y);
      } else {          // vertical: snap x
        const x=snap(runPerp,runW);
        ctx.moveTo(x,runAlong[0]);
        for (let i=1;i<runAlong.length;i++) ctx.lineTo(x,runAlong[i]);
      }
      ctx.stroke();
    }
    runType=0; runAlong=[];
  };
  for (const sp of s.subpaths){
    let ux=0,uy=0,dx=0,dy=0;
    let init=false;
    for (const c of sp){
      if (c[0]==='M'){
        flush();
        ux=c[1]/TWIP; uy=c[2]/TWIP;
        dx=devX(ux,uy); dy=devY(ux,uy); init=true;
        continue;
      }
      if (!init){ init=true; continue; }
      if (c[0]==='Q'){
        const nux=c[3]/TWIP, nuy=c[4]/TWIP;
        const qx=devX(c[1]/TWIP,c[2]/TWIP), qy=devY(c[1]/TWIP,c[2]/TWIP);
        const ex=devX(nux,nuy), ey=devY(nux,nuy);
        flush();
        ctx.lineWidth=perpW(nux-ux,nuy-uy);
        ctx.beginPath();
        ctx.moveTo(dx,dy);
        ctx.quadraticCurveTo(qx,qy,ex,ey);
        ctx.stroke();
        ux=nux; uy=nuy; dx=ex; dy=ey;
        continue;
      }
      // straight line
      const nux=c[1]/TWIP, nuy=c[2]/TWIP;
      const ex=devX(nux,nuy), ey=devY(nux,nuy);
      const sdx=nux-ux, sdy=nuy-uy;
      const ddx=ex-dx, ddy=ey-dy;
      let type=0;
      if (Math.abs(ddy)<0.01) type=1; else if (Math.abs(ddx)<0.01) type=2;
      if (type && type===runType &&
          Math.abs((type===1?dy:dx)-runPerp)<0.01){
        runAlong.push(type===1?ex:ey);
      } else if (type){
        flush();
        runType=type;
        runPerp = type===1 ? dy : dx;
        runAlong = type===1 ? [dx,ex] : [dy,ey];
        runW = perpW(sdx,sdy);
      } else {
        flush();
        ctx.lineWidth=perpW(sdx,sdy);
        ctx.beginPath();
        ctx.moveTo(dx,dy);
        ctx.lineTo(ex,ey);
        ctx.stroke();
      }
      ux=nux; uy=nuy; dx=ex; dy=ey;
    }
    flush();
  }
}

// SWF radial gradients live in the -16384..16384 square and are pushed through
// an arbitrary affine, so a non-conformal matrix (unequal x/y scale or skew)
// makes the iso-stop rings ellipses. Canvas only offers circular ones, so the
// fill is painted under CTM' = CTM * F^-1 with F(p) = c + L^-1(p-c): the path
// is already baked into device space at add time, only the gradient's space
// moves, and G(F(p)) = |L^-1(p-c)|/819.2 is exactly SWF's t. Verified against
// Chrome: path points are device-space at add, gradients use the paint-time CTM.
function radialEllipse(m){
  if(!m) return null;
  const m0=m[0],m1=m[1],m2=m[2],m3=m[3];
  const det=m0*m3-m2*m1;
  if(!det) return null;
  const s0=m0*m0+m1*m1, s1=m2*m2+m3*m3;
  const dot=m0*m2+m1*m3;
  const eps=1e-9*Math.sqrt(Math.max(s0*s1,1e-60));
  if(Math.abs(s0-s1)<=1e-9*Math.max(s0,s1,1e-60) && Math.abs(dot)<=eps) return null;
  const cx=m[4]/TWIP, cy=m[5]/TWIP;
  return {a:m0,b:m1,c:m2,d:m3,
          e:cx-(m0*cx+m2*cy), f:cy-(m1*cx+m3*cy),
          gx:cx, gy:cy, r:16384/TWIP};
}

function makeGradient(ctx,f,cx,E){
  // gradient matrix maps the standard [-16384..16384] gradient square
  const m=f.matrix;
  let grad;
  if (f.kind==='linear'){
    // endpoints (-16384,0) and (16384,0) transformed
    const p0=applyMat(m,-16384,0), p1=applyMat(m,16384,0);
    grad=ctx.createLinearGradient(p0[0]/TWIP,p0[1]/TWIP,p1[0]/TWIP,p1[1]/TWIP);
  } else if (E){
    grad=ctx.createRadialGradient(E.gx,E.gy,0,E.gx,E.gy,E.r);
  } else {
    const c=applyMat(m,0,0), e=applyMat(m,16384,0);
    const r=Math.hypot(e[0]-c[0],e[1]-c[1])/TWIP;
    grad=ctx.createRadialGradient(c[0]/TWIP,c[1]/TWIP,0,c[0]/TWIP,c[1]/TWIP,r||1);
  }
  for (const st of f.stops){ try{ grad.addColorStop(Math.max(0,Math.min(1,st[0])), applyCx(st[1],cx)); }catch(e){} }
  return grad;
}

function paintFill(ctx,f,cx){
  if (f.kind==='solid'){
    pathFor(ctx,f.subpaths);
    ctx.fillStyle=applyCx(f.color,cx);
    ctx.fill('evenodd');
  } else if (f.kind==='linear'||f.kind==='radial'){
    pathFor(ctx,f.subpaths);
    const E=(f.kind==='radial')?radialEllipse(f.matrix):null;
    if (E){
      ctx.save();
      ctx.transform(E.a,E.b,E.c,E.d,E.e,E.f);
      ctx.fillStyle=makeGradient(ctx,f,cx,E);
      ctx.fill('evenodd');
      ctx.restore();
    } else {
      ctx.fillStyle=makeGradient(ctx,f,cx);
      ctx.fill('evenodd');
    }
  } else if (f.kind==='bitmap'){
    pathFor(ctx,f.subpaths);
    ctx.fillStyle=bitmapFill(ctx,f,cx);
    ctx.fill('evenodd');
  } else {
    pathFor(ctx,f.subpaths);
    ctx.fillStyle=applyCx(f.color||'#888888',cx);
    ctx.fill('evenodd');
  }
}
function applyMat(m,x,y){ return [m[0]*x+m[2]*y+m[4], m[1]*x+m[3]*y+m[5]]; }

// ---------- StaticText (DefineText / DefineText2) ----------
// Flash draws static text from the outlines embedded in DefineFont2/3; there
// is no device-font fallback (a substitute face changes glyph shapes and the
// advance widths the tag records). Glyph coordinates are font em units
// (DefineFont2 = 1024, DefineFont3 = 20480), so one unit maps to
// height_twips / scale twips.
function glyphPath(ctx, subpaths){
  ctx.beginPath();
  for (const sp of subpaths){
    for (const c of sp){
      if (c[0]==='M') ctx.moveTo(c[1],c[2]);
      else if (c[0]==='L') ctx.lineTo(c[1],c[2]);
      else ctx.quadraticCurveTo(c[1],c[2],c[3],c[4]);
    }
    ctx.closePath();
  }
}
// Embedded DefineFont2/3 support for DefineEditText (memo L44: wrain の埋め込み
// フォント).  fontStack() は CSS ファミリ名しか返せないので "D3 Superstructurism
// Outline" 等は必ずシステムフォントへフォールバックし、Outline / Inline の対が
// 同一形状に潰れていた。埋め込みグリフが有れば必ずそれを使う。
function fontGlyphMap(f){
  if (!f._map){
    const m=Object.create(null), cs=f.codes||[];
    for (let i=0;i<cs.length;i++) m[cs[i]]=i;
    f._map=m;
  }
  return f._map;
}
function fontEmbed(f){
  return !!(f && f.glyphs && f.glyphs.length && f.codes && f.codes.length &&
            f.advances && f.advances.length);
}
function fontAdvanceOf(f, code){
  const i=fontGlyphMap(f)[code];
  return (i===undefined)?0:f.advances[i];
}
// 行幅（埋め込み時はグリフ advance の和、非埋め込みは canvas 測定）
function textLineWidth(f,k,s,ctx){
  let w=0;
  for (let i=0;i<s.length;i++){
    const gi=fontGlyphMap(f)[s.charCodeAt(i)];
    if (gi!==undefined && f.advances) w+=f.advances[gi]*k;
    else if (ctx) w+=ctx.measureText(s[i]).width;
  }
  return w;
}
// その行に1つでも埋め込みグリフが無ければ、フォールバック文字と同じ経路
//（textBaseline='top' + fillText）に戻す（ベースライン位置がずれないように）
function lineHasGlyph(f,s){
  const m=fontGlyphMap(f);
  for (let i=0;i<s.length;i++) if (m[s.charCodeAt(i)]!==undefined) return true;
  return false;
}
// 1 行をグリフ単位で描く（pen は baseline 上の x、y は baseline）
function drawTextLine(ctx,f,k,s,x,y){
  let pen=x;
  for (let i=0;i<s.length;i++){
    const code=s.charCodeAt(i);
    const gi=fontGlyphMap(f)[code];
    const g=(gi===undefined)?null:f.glyphs[gi];
    if (g && g.length){
      ctx.save();
      ctx.translate(pen,y);
      ctx.scale(k,k);
      glyphPath(ctx,g);
      ctx.fill();
      ctx.restore();
      pen+=f.advances[gi]*k;
    } else {
      ctx.fillText(s[i],pen,y);
      pen+=ctx.measureText(s[i]).width;
    }
  }
}
class StaticText {
  constructor(def, parent){
    this.def=def; this.parent=parent; this.name='';
    this.props={_x:0,_y:0,_xscale:100,_yscale:100,_alpha:100,_visible:1,_rotation:0};
    this.matrix=[1,0,0,1,0,0];   // set by placement
    this.cxform=null;
  }
  render(ctx,pcx){
    const d=this.def;
    if (this.props._visible===0) return;
    const pl=this.parent && this.parent.player;
    const fg=pl ? pl.fontglyphs : null;
    if (!fg) return;
    ctx.save();
    const tm=d.matrix;
    if (tm) ctx.transform(tm[0],tm[1],tm[2],tm[3],tm[4]/TWIP,tm[5]/TWIP);
    const m=this.matrix;
    ctx.transform(m[0],m[1],m[2],m[3],m[4]/TWIP,m[5]/TWIP);
    const cx=combineCx(pcx,this.cxform,this.props._alpha);
    // DefineText records inherit font/color/height/x/y from the previous
    // record when their flags are absent (SWF spec; Ruffle keeps the pen
    // and style state across records). Only the first metro janken record
    // carries font+color+h — the rest used to be skipped entirely.
    let curFont, curColor='#000000', curH=0, penX=0, penY=0;
    for (const r of (d.recs||[])){
      if (r.font!==undefined) curFont=r.font;
      if (r.color!==undefined) curColor=r.color;
      if (r.h!==undefined) curH=r.h;
      if (r.x!==undefined) penX=r.x;
      if (r.y!==undefined) penY=r.y;
      const f=fg[String(curFont)];
      if (!f || !f.glyphs) continue;
      const k=curH/f.scale/TWIP;
      if (!k) continue;
      ctx.fillStyle=applyCx(curColor,cx);
      let px=penX/TWIP;
      const py=penY/TWIP;
      for (const ent of (r.ents||[])){
        const g=f.glyphs[ent[0]];
        if (g && g.length){
          ctx.save();
          ctx.translate(px,py);
          ctx.scale(k,k);
          glyphPath(ctx,g);
          ctx.fill();
          ctx.restore();
        }
        px+=(ent[1]||0)/TWIP;
      }
      penX=px*TWIP;
    }
    ctx.restore();
  }
}

// ---------- TextInst (EditText) ----------
class TextInst {
  constructor(def, parent){
    this.def=def; this.parent=parent; this.name='';
    this.props={_x:0,_y:0,_xscale:100,_yscale:100,_alpha:100,_visible:1,_rotation:0};
    this.matrix=[1,0,0,1,0,0];   // set by placement
    this.cxform=null;
  }
  // Text content: a bound variable wins once it has a value; until then Flash
  // keeps displaying the authored initial text (lines' readonly "Password"
  // label is the only field in the SWF that has both a var and initial text).
  // Scope: DefineEditText's VariableName is tied to the timeline the field
  // resides on (SWF spec + O'Reilly 18.1.1), NOT the AVM1 scope chain -- the
  // field's own writes already go to this.parent (see Player._typeChar), so the
  // read must match.  catalina: menu field /40/10/1 var="t" authored as
  // "じゅんび\rしゃべる\rＷebsite"; root frame 11 does setvariable "t"="じゅんび",
  // and a scope-chain read collapsed the 3-item menu to 1 line (memo L27).
  _boundText(){
    const d=this.def;
    if (d.var && d.var!==''){
      const v=this.parent.getVar(d.var, true);
      if (v!==undefined && v!==null) return toStr(v);
    }
    return d.text||'';
  }
  render(ctx,pcx){
    const d=this.def;
    if (this.props._visible===0) return;
    const text=this._boundText();
    ctx.save();
    const m=this.matrix;
    ctx.transform(m[0],m[1],m[2],m[3],m[4]/TWIP,m[5]/TWIP);
    const b=d.bounds;
    const cx=combineCx(pcx,this.cxform,this.props._alpha);
    const pl=this.parent && this.parent.player;
    // DefineEditText Border: Flash hardcodes a white background fill + black
    // 1px border (the tag carries no colors). gj21 win screen (root f23) places
    // edittext169 border=true at y139-222px: GT/Adobe show the white box, ours
    // rendered a black hole.
    if (d.border){
      const bx=b[0]/TWIP, by=b[2]/TWIP, bw=(b[1]-b[0])/TWIP, bh=(b[3]-b[2])/TWIP;
      ctx.fillStyle=applyCx('#ffffff',cx);
      ctx.fillRect(bx,by,bw,bh);
      const s=(pl&&pl.scale)?pl.scale:1;
      ctx.strokeStyle=applyCx('#000000',cx);
      ctx.lineWidth=1/s;
      ctx.strokeRect(bx+0.5/s,by+0.5/s,bw-1/s,bh-1/s);
    }
    // Ruffle: GUTTER=2px internal padding on all sides (html/_r_edit_text.rs).
    // origin = bounds.topLeft + GUTTER; wordwrap width = bounds.width - GUTTER*2;
    // horizontal mask = bounds.grow_x(-GUTTER).
    const GUTTER=2;
    const bw=(b[1]-b[0])/TWIP, bh=(b[3]-b[2])/TWIP;
    const x=b[0]/TWIP+GUTTER, y=b[2]/TWIP+GUTTER;
    const h=(d.height||240)/TWIP;
    ctx.translate(x,y);
    ctx.fillStyle= d.color? applyCx(d.color,cx) : applyCx('#000000',cx);
    const fg=pl ? pl.fontglyphs : null;
    const ef=fg ? fg[d.font] : null;
    const emb=fontEmbed(ef);
    const k=emb ? h/ef.scale : 0;
    // 埋め込み時はグリフ原点＝ベースラインなので、行先頭から FontAscent 分下げる
    const bl=emb ? ((ef.ascent!=null ? ef.ascent : 800)*k) : 0;
    ctx.font=`${h}px ${pl ? pl.fontStack(d.font) : '"MS Gothic",monospace'}`;
    ctx.textBaseline= emb ? 'alphabetic' : 'top';
    const measure = s => emb ? textLineWidth(ef,k,s,ctx) : ctx.measureText(s).width;
    const align=d.align||0; // 0 left,1 right,2 center
    // margins are in twips relative to the content box (already gutter-inset)
    const lm=(d.leftmargin||0)/TWIP, rm=(d.rightmargin||0)/TWIP;
    const boxW=Math.max(0, bw-GUTTER*2-lm-rm);
    let lines=String(text).split(/\r\n|\r|\n/);
    if (d.wordwrap){
      const w=[];
      for (const para of lines){
        if (boxW<=0){ w.push(para); continue; }
        let line='';
        for (const ch of para){
          const t=line+ch;
          if (line!=='' && measure(t)>boxW){
            const sp=line.lastIndexOf(' ');
            if (sp>0){ w.push(line.slice(0,sp)); line=line.slice(sp+1)+ch; }
            else { w.push(line); line=ch; }
          } else line=t;
        }
        w.push(line);
      }
      lines=w;
    }
    let yy=0;
    // Flash Lite quantizes font sizes to device font sizes; line pitch = height + leading.
    const lh=h+(d.leading||0)/TWIP;
    // Clip = the field bounds themselves (Adobe GT). Ruffle masks to
    // bounds.grow_x(-GUTTER), but Flash shows glyph ink all the way to
    // bounds.right: wrain timer (et47 '00:00' / et45 '.00') has ink ending
    // exactly at bounds, so the GUTTER-shaved mask sliced ~2px off the last
    // glyph's right border (task_wrain 右端が欠けている). After translate
    // (+GUTTER), full bounds = local rect(-GUTTER, -GUTTER, bw, bh);
    // y range is unchanged (already full bounds height).
    ctx.save();
    ctx.beginPath();
    ctx.rect(-GUTTER, -GUTTER, bw, bh);
    ctx.clip();
    for (const ln of lines){
      let xx=lm;
      const use=emb && lineHasGlyph(ef,ln);
      if (align===2){ xx=lm+(boxW-measure(ln))/2; }
      else if (align===1){ xx=lm+boxW-measure(ln); }
      ctx.textBaseline = use ? 'alphabetic' : 'top';
      if (use) drawTextLine(ctx,ef,k,ln,xx,yy+bl);
      else ctx.fillText(ln,xx,yy);
      yy+=lh;
    }
    ctx.restore();
    // focused input caret (blinking bar at end of text)
    if (this.parent && this.parent.player && this.parent.player._focus===this
        && Math.floor(performance.now()/400)%2===0){
      const lastW=measure(lines[lines.length-1]||'');
      const lastUse=emb && lineHasGlyph(ef,lines[lines.length-1]||'');
      ctx.fillRect(lastW, lastUse ? yy-lh+bl-h*0.85 : yy-lh, 1, h*0.85);
    }
    ctx.restore();
  }
}

// ---------- ButtonInst ----------
class ButtonInst {
  constructor(player, def, parent){
    this.player=player; this.def=def; this.parent=parent; this.name='';
    this.matrix=[1,0,0,1,0,0]; this.cxform=null;
    this.props={_x:0,_y:0,_xscale:100,_yscale:100,_alpha:100,_visible:1,_rotation:0};
    this.state='up';   // 'up' | 'over' | 'down' (driven by Player pointer input)
    this._rec={};      // charId -> TextInst/Clip instance cache (records can be sprites/etexts)
  }
  // record characters may be shapes (drawn directly), edittexts or sprites.
  _inst(id){
    if (id===undefined || id===null) return null;
    if (this._rec[id]!==undefined) return this._rec[id];
    let o=null;
    const p=this.player;
    if (p.edittexts[id]){
      o=new TextInst(p.edittexts[id], this.parent);
    } else if (p.sprites[id]){
      o=new Clip(p, p.sprites[id], this, '');
    }
    if (o) o.charId=id;
    this._rec[id]=o;
    return o;
  }
  _advanceTick(){
    for (const id in this._rec){
      const o=this._rec[id];
      if (o && o._advanceTick) o._advanceTick();
    }
  }
  _execTick(){
    for (const id in this._rec){
      const o=this._rec[id];
      if (o && o._execTick) o._execTick();
    }
  }
  render(ctx,pcx,opts){
    if (this.props._visible===0) return;
    // record state bits: 0x01=up 0x02=over 0x04=down 0x08=hitTest
    const want = this.state==='down' ? 0x04 : this.state==='over' ? 0x02 : 0x01;
    let recs=this.def.records.filter(r=>r.states & want);
    if (!recs.length && want!==0x01) recs=this.def.records.filter(r=>r.states & (want===0x04?0x02:0x01));
    if (!recs.length && want===0x04) recs=this.def.records.filter(r=>r.states & 0x01);
    recs.sort((a,b)=>(a.depth||0)-(b.depth||0));
    ctx.save();
    const m=this.matrix;
    ctx.transform(m[0],m[1],m[2],m[3],m[4]/TWIP,m[5]/TWIP);
    const cx=combineCx(pcx,this.cxform,this.props._alpha);
    for (const r of recs){
      const sh=this.player.shapes[r.id];
      const rm=r.matrix||[1,0,0,1,0,0];
      // Per-record ColorTransform (DefineButton2) — hover/down recolor when
      // up and over share the same shape (lines/munou).
      const rcx=r.cxform?combineCx(cx,r.cxform):cx;
      ctx.save();
      ctx.transform(rm[0],rm[1],rm[2],rm[3],rm[4]/TWIP,rm[5]/TWIP);
      if (sh){
        drawShape(ctx,sh,rcx,opts);
      } else {
        const o=this._inst(r.id);
        if (o){
          o.matrix=[1,0,0,1,0,0];
          if (o.cxform!==undefined) o.cxform=null;
          o.render(ctx,rcx,opts);
        }
      }
      ctx.restore();
    }
    ctx.restore();
  }
}

window.Player = Player;
window.Clip = Clip;
// Global device-font override: ?font=Family%20Name (wins over JSON/SWF names)
Player.fontOverride = (()=>{
  try { return new URLSearchParams(location.search).get('font') || null; }
  catch(e){ return null; }
})();
