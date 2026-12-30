const {test}=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs');
const data=file=>'data:text/javascript;base64,'+fs.readFileSync(file).toString('base64');const domainURL=data('dist/domain.js'),domain=import(domainURL),model=import(data('dist/vision-model.js'));
const tracking=import('data:text/javascript;base64,'+Buffer.from(fs.readFileSync('dist/model-tracking.js','utf8').replace("'./domain.js'",JSON.stringify(domainURL))).toString('base64'));
global.fetch=undefined;const raw=require('../dist/rules/ffish.js'),rules=raw.calledRun?Promise.resolve(raw):new Promise(r=>raw.onRuntimeInitialized=()=>r(raw));
test('model decodes empty, unknown and joint red/black classes without inventing a side',async()=>{const m=await model,d=Array(90*16).fill(0);for(let i=0;i<90;i++)d[i*16]=1;d[0]=0;d[13]=1;d[16]=0;d[16+6]=.52;d[16+13]=.48;d[32]=0;d[33]=1;const r=m.decodeLayout({data:d});assert.equal(r.board[0],'r');assert.equal(r.board[1],'R');assert.deepEqual(r.missing,[2]);assert.ok(r.uncertain.includes(1));assert.deepEqual(r.sideUncertain,[1]);assert.throws(()=>m.decodeLayout({data:[1]}));});
test('projective warp preserves all four source corners and supports reversed orientation',async()=>{const m=await model,a=[{x:0,y:0},{x:1,y:0},{x:0,y:1},{x:1,y:1}],b=[{x:50,y:20},{x:400,y:30},{x:40,y:500},{x:410,y:510}],f=m.projectiveMap(a,b);for(let i=0;i<4;i++){const p=f(a[i].x,a[i].y);assert.ok(Math.hypot(p.x-b[i].x,p.y-b[i].y)<1e-6);}assert.deepEqual(m.rectangleCorners([b[0],b[3]],true),[b[3],{x:50,y:510},{x:410,y:20},b[0]]);assert.throws(()=>m.projectiveMap(a,[b[0],b[0],b[0],b[0]]));});
test('semantic tracking reconciles one move and a missed reply using actual chess rules',async()=>{const t=await tracking,d=await domain,f=await rules,start=d.readFen(d.START_FEN),b=new f.Board('xiangqi');try{assert.equal(t.matchRecognizedMoves(f,start,{board:start.board,missing:[],uncertain:[]}).state,'unchanged');b.push('b3e3');let observed={board:d.readFen(b.fen()).board,missing:[],uncertain:[]};assert.deepEqual(t.matchRecognizedMoves(f,start,observed).moves,['b3e3']);b.push('b10c8');observed.board=d.readFen(b.fen()).board;assert.deepEqual(t.matchRecognizedMoves(f,start,observed).moves,['b3e3','b10c8']);observed.missing=[0];assert.equal(t.matchRecognizedMoves(f,start,observed).state,'uncertain');observed.missing=[];observed.uncertain=[64];assert.equal(t.matchRecognizedMoves(f,start,observed).state,'uncertain');observed.uncertain=[];assert.equal(t.matchRecognizedMoves(f,start,observed,1).state,'uncertain');}finally{b.delete();}});
test('semantic tracking rejects illegal changes and never mutates the confirmed board',async()=>{const t=await tracking,d=await domain,f=await rules,start=d.readFen(d.START_FEN),copy=JSON.stringify(start);const b=start.board.slice();b[49]=b[64];b[64]=null;assert.equal(t.matchRecognizedMoves(f,start,{board:b,missing:[],uncertain:[]}).state,'uncertain');assert.equal(JSON.stringify(start),copy);});
test('pose preprocessing preserves OpenCV centre sampling and black letterbox padding',async()=>{const m=await model,width=12,height=8,data=new Uint8ClampedArray(width*height*4);for(let y=0;y<height;y++)for(let x=0;x<width;x++){const i=(y*width+x)*4;data[i]=x*10;data[i+1]=y*15;data[i+2]=50;data[i+3]=255;}const tensor=m.poseTensor({width,height,data});for(const [c,v,mean,std] of [[0,60,123.675,58.395],[1,60,116.28,57.12],[2,50,103.53,57.375]]){assert.ok(Math.abs(tensor[c*65536+128*256+128]-(v-mean)/std)<1e-6);assert.ok(Math.abs(tensor[c*65536]-(-mean/std))<1e-6);}});

test('a black move advances to red, and corrects an incorrectly selected initial turn',async()=>{
 const t=await tracking,d=await domain,f=await rules,b=new f.Board('xiangqi');
 try{
  b.push('b3e3');const before=d.readFen(b.fen());b.push('b10c8');
  const observation={...d.readFen(b.fen()),missing:[],uncertain:[]};
  const normal=t.matchRecognizedMoves(f,before,observation);
  assert.equal(normal.startSide,'b');assert.equal(normal.nextSide,'w');assert.equal(normal.correctedTurn,false);
  const stale={...before,side:'w'},match=t.matchRecognizedMoves(f,stale,observation);
  assert.equal(match.correctedTurn,true);assert.equal(match.startSide,'b');assert.equal(match.nextSide,'w');
  const updated=t.reconcileTrackedPosition(f,stale,match);assert.deepEqual(updated.board,observation.board);assert.equal(updated.side,'w');
  assert.equal(updated.baseFen,d.writeFen(stale.board,'b'));assert.deepEqual(updated.moves,['b10c8']);
  assert.throws(()=>t.reconcileTrackedPosition(f,updated,match),/局面已变化/);
  assert.equal(t.matchRecognizedMoves(f,stale,{board:stale.board,missing:[],uncertain:[]}).state,'unchanged');
 }finally{b.delete();}
});
test('synchronizing missed replies preserves the real side and move history atomically',async()=>{
 const t=await tracking,d=await domain,f=await rules,b=new f.Board('xiangqi');
 try{
  let position={...d.readFen(d.START_FEN),baseFen:d.START_FEN,moves:[],names:[]};
  for(const sequence of [['b3e3'],['b10c8'],['h1g3','h10g8']]){
   for(const move of sequence)assert.ok(b.push(move));
   const observed={board:d.readFen(b.fen()).board,missing:[],uncertain:[]},match=t.matchRecognizedMoves(f,position,observed);
   const original=JSON.stringify(position);position=t.reconcileTrackedPosition(f,position,match);
   assert.equal(position.side,d.readFen(b.fen()).side);assert.deepEqual(position.board,observed.board);
   assert.notEqual(JSON.stringify(position),original);
  }
  assert.deepEqual(position.moves,['b3e3','b10c8','h1g3','h10g8']);assert.equal(position.names.length,4);
 }finally{b.delete();}
});
test('a transient observation or repeated video frame cannot switch the turn',async()=>{
 const t=await tracking,d=await domain,f=await rules,b=new f.Board('xiangqi'),gate=t.createObservationGate();
 try{
  const position=d.readFen(d.START_FEN);b.push('b3e3');const match=t.matchRecognizedMoves(f,position,{board:d.readFen(b.fen()).board,missing:[],uncertain:[]});
  assert.equal(gate.observe(match,1).state,'pending');assert.equal(gate.observe(match,1).state,'pending');
  gate.observe({state:'uncertain'},2);assert.equal(gate.observe(match,3).state,'pending');
  assert.equal(gate.observe(match,4).state,'move');assert.equal(gate.observe(match,5).state,'pending');
  gate.reset();assert.equal(gate.observe(match,6).state,'pending');
  assert.equal(t.semanticProbeDue(1499,0),false);assert.equal(t.semanticProbeDue(1500,0),true);
 }finally{b.delete();}
});
test('resetting to standard starting position from midgame is detected as a new game and gated',async()=>{
 const t=await tracking,d=await domain,f=await rules,gate=t.createObservationGate();
 const midgame=d.readFen('4k4/3R1R3/2N1P4/9/9/9/9/9/9/4K4 b - - 0 1');
 const fresh=d.readFen(d.START_FEN);
 const observed=t.matchRecognizedMoves(f,midgame,{board:fresh.board,missing:[],uncertain:[]});
 assert.equal(observed.state,'new-game');assert.equal(observed.nextSide,'w');
 assert.equal(gate.observe(observed,1).state,'pending');
 assert.equal(gate.observe(observed,2).state,'new-game');
});
test('EMA probability smoother absorbs 1-frame cursor/glow glitch and converges on real moves',async()=>{
 const t=await tracking,m=await model,d=await domain,labels=m.MODEL_LABELS;
 const makeProbs=(board,override={})=>{
  const p=new Float32Array(90*16);
  for(let i=0;i<90;i++){
   const base=i*16;
   if(override[i]){for(const [k,v] of Object.entries(override[i]))p[base+labels.indexOf(k)]=v;}
   else p[base+labels.indexOf(board[i]||'.')]=1;
  }
  return m.decodeLayout({data:p});
 };
 const start=d.readFen(d.START_FEN).board,smoother=t.createProbabilitySmoother(0.62);
 const clean=smoother.update(makeProbs(start),1);
 assert.equal(clean.board[64],'C');
 // 1-frame cursor/glow spike on square 64 (b3 red cannon) with 'x' at 0.58 and 'C' at 0.38
 const glitched=smoother.update(makeProbs(start,{64:{x:0.58,C:0.38,'.':0.04}}),2);
 assert.equal(glitched.board[64],'C');
 // Real move b3e3: frame 1 starts moving, frame 2 converges strongly
 const moved=d.moveBoard(start,'b3e3');
 smoother.update(makeProbs(moved),3);
 const settled=smoother.update(makeProbs(moved),4);
 assert.equal(settled.board[64],null);assert.equal(settled.board[67],'C');assert.ok(settled.confidence[67]>80);
});
test('tolerant matching ignores localized cursor/glow occlusion on unchanged board and unrelated squares during moves',async()=>{
 const t=await tracking,d=await domain,f=await rules,start=d.readFen(d.START_FEN);
 // 2 squares covered by cursor/glow on static board -> still unchanged in tolerant mode
 const noisyBoard=start.board.slice();noisyBoard[0]=null;noisyBoard[64]=null;
 const staticRes=t.matchRecognizedMoves(f,start,{board:noisyBoard,missing:[0,64],uncertain:[0,64]},6000,{tolerateNoise:true});
 assert.equal(staticRes.state,'unchanged');assert.equal(staticRes.toleratedNoise,2);
 // Real move b3e3 while unrelated corner a10 (index 0) is covered by mouse cursor
 const movedBoard=d.moveBoard(start.board,'b3e3');movedBoard[0]=null;
 const movedRes=t.matchRecognizedMoves(f,start,{board:movedBoard,missing:[0],uncertain:[0]},6000,{tolerateNoise:true});
 assert.equal(movedRes.state,'move');assert.deepEqual(movedRes.moves,['b3e3']);assert.equal(movedRes.toleratedNoise,1);
 // Occluding move's own destination square must NOT guess the move
 const blockedTo=d.moveBoard(start.board,'b3e3');blockedTo[67]=null;
 const blockedRes=t.matchRecognizedMoves(f,start,{board:blockedTo,missing:[67],uncertain:[67]},6000,{tolerateNoise:true});
 assert.equal(blockedRes.state,'uncertain');
});
test('ponder cache extracts legal instant replies from opponent-turn multi-PV results',async()=>{
 const t=await tracking,d=await domain,f=await rules,b=new f.Board('xiangqi');
 try{
  b.push('b3e3');const oppPos=d.readFen(b.fen());
  const cache=t.buildPonderCache(f,oppPos,[
   {rank:1,depth:12,score:-35,scoreType:'cp',bound:false,pv:['b10c8','h1g3','a10b10']},
   {rank:2,depth:11,score:-60,scoreType:'cp',bound:false,pv:['h10g8','b1c3']}
  ]);
  assert.equal(cache.size,2);
  const hit=cache.get('b10c8');
  assert.equal(hit.replyMove,'h1g3');assert.equal(hit.score,35);assert.equal(hit.side,'w');
 }finally{b.delete();}
});
test('inferValidSide detects checked side on midgame lock and rejects impossible double-check boards',async()=>{
 const t=await tracking,d=await domain,f=await rules;
 // Red chariot at f8 right next to black general at e8 -> Black is in check, so Black MUST move even if Red is preferred.
 const checkPos=d.readFen('9/9/4kR3/9/9/9/9/9/9/3K5 w - - 0 1');
 const res=t.inferValidSide(f,checkPos.board,'w');
 assert.equal(res.valid,true);assert.equal(res.side,'b');assert.equal(res.inferred,true);
 // Double-check impossible board (black rook checking red king AND red rook checking black king simultaneously).
 const impossible=d.readFen('9/9/4kR3/9/9/9/9/9/9/3Kr4 w - - 0 1');
 const bad=t.inferValidSide(f,impossible.board,'w');
 assert.equal(bad.valid,false);
});
