// ZORVA by VORA - Cloudflare Worker (API + app). Secrets: ADMIN_CODE, SESSION_SECRET, OWNER_EMAIL, STREAM_ACCOUNT_ID, STREAM_API_TOKEN, PAYMEGATE_API_KEY, PAYMEGATE_WEBHOOK_SECRET
// PAYMEGATE = MAIN payment (active). ALCHEMY = SLEEPING, kept but never used. Do not delete Alchemy code.
import html from './index.html';
const J=(o,s=200)=>new Response(JSON.stringify(o),{status:s,headers:{'content-type':'application/json'}});
const enc=new TextEncoder();
const hex=b=>[...new Uint8Array(b)].map(x=>x.toString(16).padStart(2,'0')).join('');
const sha=async s=>hex(await crypto.subtle.digest('SHA-256',enc.encode(s)));
async function hmac(k,s){const key=await crypto.subtle.importKey('raw',enc.encode(k),{name:'HMAC',hash:'SHA-256'},false,['sign']);return hex(await crypto.subtle.sign('HMAC',key,enc.encode(s)));}
const SECRET=e=>e.SESSION_SECRET||'DEMO_SECRET_CHANGE_ME';
async function mk(e,uid){const x=uid+'.'+(Date.now()+6048e5);return x+'.'+await hmac(SECRET(e),x);}
async function auth(e,r){const [u,x,s]=((r.headers.get('authorization')||'').replace('Bearer ','')||new URL(r.url).searchParams.get('t')||'').split('.');
  if(!s||+x<Date.now()||await hmac(SECRET(e),u+'.'+x)!==s)return null;
  const row=await e.DB.prepare('SELECT * FROM users WHERE id=?').bind(+u).first();return row&&!row.blocked?row:null;}
// PRIVATE OWNER ALERTS -> stored in D1; OWNER_EMAIL is a secret, never shown in app.
// TODO(email): plug an email sender here (e.g. MailChannels/Resend) using e.OWNER_EMAIL.
// Email via Resend (my choice of provider - needs RESEND_KEY; no key = skipped silently).
const mail=async(e,to,subject,text)=>{if(!e.RESEND_KEY||!to)return;await fetch('https://api.resend.com/emails',{method:'POST',headers:{authorization:'Bearer '+e.RESEND_KEY,'content-type':'application/json'},body:JSON.stringify({from:e.MAIL_FROM||'ZORVA <onboarding@resend.dev>',to,subject,text})}).catch(()=>{})};
const alertOwner=async(e,kind,body)=>{await e.DB.prepare('INSERT INTO alerts(kind,body,created) VALUES(?,?,?)').bind(kind,body,Date.now()).run();await mail(e,e.OWNER_EMAIL,'ZORVA '+kind,body)};
// Monthly payout (cron, 1st of month): queues last month's creator earnings. Bank transfer itself is MANUAL until a payout provider is added.
async function payout(e){const d=new Date(),start=Date.UTC(d.getUTCFullYear(),d.getUTCMonth(),1);
 for(const r of (await e.DB.prepare('SELECT creator_id,SUM(amount) s FROM earnings WHERE paid=0 AND created<? GROUP BY creator_id').bind(start).all()).results)await alertOwner(e,'Payout Alert',`Pay creator #${r.creator_id} $${r.s.toFixed(2)}`);
 await e.DB.prepare('UPDATE earnings SET paid=1 WHERE paid=0 AND created<?').bind(start).run();}
// LIVE VIDEO: Cloudflare Stream Live Input. Secrets: STREAM_ACCOUNT_ID + STREAM_API_TOKEN. Missing/failed = chat-only live (nothing breaks).
// Host publishes with WHIP (camera in browser); fans watch HLS through the Stream player. whip_url + stream_key are secret: only /api/live/info gives them to the host.
async function newInput(e,title){if(!e.STREAM_ACCOUNT_ID||!e.STREAM_API_TOKEN)return null;
 try{const r=await fetch(`https://api.cloudflare.com/client/v4/accounts/${e.STREAM_ACCOUNT_ID}/stream/live_inputs`,{method:'POST',headers:{authorization:'Bearer '+e.STREAM_API_TOKEN,'content-type':'application/json'},body:JSON.stringify({meta:{name:'ZORVA '+title},recording:{mode:'automatic'}})});
  const j=await r.json(),x=j.result;if(!j.success||!x||!x.webRTC)return null;const o=x.webRTCPlayback?new URL(x.webRTCPlayback.url).origin:'';
  return{uid:x.uid,whip:x.webRTC.url,rtmps:x.rtmps?x.rtmps.url:'',key:x.rtmps?x.rtmps.streamKey:'',hls:o?`${o}/${x.uid}/manifest/video.m3u8`:''}}catch{return null}}
// PRICE IS BOSS: level comes ONLY from amount paid.
const level=a=>a>=1e6?'ONE OF ONE BLACK DIAMOND':a>=1e4?'ROYAL':a>=1e3?'DIAMOND':a>=100?'GOLD':a>=20?'SILVER':'BRONZE';
// FRAUD: 1 warning, then permanent block.
async function warn(e,u,why){const w=u.warnings+1;await e.DB.prepare('UPDATE users SET warnings=?,blocked=? WHERE id=?').bind(w,w>=2?1:0,u.id).run();
  await alertOwner(e,'Fraud Alert',`${u.email}: ${why} (warning ${w})`);
  return w>=2?'You are blocked permanently.':'Stop this nonsense, if you try again, we go block you permanently.';}
// PAYMEGATE - MAIN PAYMENT. Auto-creates product for ANY amount the buyer types ($1, $37, $1000...). No fixed products.
async function paymegateCheckout(e, orderId, amount, email){
  try{
    const r = await fetch('https://api.paymegate.com/v1/checkouts', {
      method:'POST',
      headers:{'authorization':'Bearer '+e.PAYMEGATE_API_KEY,'content-type':'application/json'},
      body: JSON.stringify({ amount: Math.round(amount*100), currency:'USD', order_id: orderId, customer_email: email||'', success_url:(e.SITE_URL||'')+'/#paid='+orderId, cancel_url:(e.SITE_URL||'')+'/#send', metadata:{orderId} })
    });
    const j = await r.json().catch(()=>({}));
    return j.checkout_url || j.url || j.pay_url || j.checkoutUrl || null;
  }catch{ return null; }
}
async function fulfillGift(e,id){const o=await e.DB.prepare("SELECT * FROM orders WHERE id=? AND status='pending'").bind(id).first();if(!o)return null;
  const u=await e.DB.prepare('SELECT * FROM users WHERE id=?').bind(o.user_id).first();const gid=crypto.randomUUID().replace(/-/g,'').slice(0,16);
  await e.DB.batch([e.DB.prepare("UPDATE orders SET status='paid' WHERE id=?").bind(id),
   e.DB.prepare('INSERT INTO gifts(id,order_id,sender_id,amount,level,message,song,occasion,sender_name,created,photo,voice,king) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)').bind(gid,id,o.user_id,o.amount,o.king?'ZORVA KING GIFT':level(o.amount),o.message,o.song,o.occasion,u.name,Date.now(),o.photo,o.voice,o.king),
   e.DB.prepare('UPDATE users SET sent_total=sent_total+? WHERE id=?').bind(o.amount,o.user_id)]);
  await alertOwner(e,'Money Alert',`$${o.amount} from ${u.email}`);
  // Creator 10%: only on REAL payment (never demo), never self-referral.
  if(o.ref&&e.PAYMEGATE_API_KEY){const c=await e.DB.prepare('SELECT id FROM users WHERE ref=? AND creator=1 AND id!=? AND blocked=0').bind(o.ref,o.user_id).first();if(c)await e.DB.prepare('INSERT OR IGNORE INTO earnings(creator_id,order_id,amount,created) VALUES(?,?,?,?)').bind(c.id,id,o.amount*0.1,Date.now()).run();}
  await mail(e,o.receiver_email,'You received a ZORVA gift',`${u.name} sent you a gift on ZORVA by VORA. Open it (you will create a free account): ${e.SITE_URL||''}/#g=${gid}`);
  return gid;}
const room=(e,k)=>e.ROOM.get(e.ROOM.idFromName(k)),post=(e,k,ev)=>room(e,k).fetch('https://room/event',{method:'POST',body:JSON.stringify(ev)}).catch(()=>{}),dmKey=(a,b)=>`dm:${Math.min(a,b)}-${Math.max(a,b)}`;
// Wrapper: live gifts, company batches and private (DM) gifts. Called ONLY after payment confirmation (webhook) or demo mode.
async function fulfill(e,id){const o=await e.DB.prepare("SELECT * FROM orders WHERE id=? AND status='pending'").bind(id).first();if(!o)return null;
 const u=await e.DB.prepare('SELECT * FROM users WHERE id=?').bind(o.user_id).first(),paid=e.DB.prepare("UPDATE orders SET status='paid' WHERE id=?").bind(id),tot=e.DB.prepare('UPDATE users SET sent_total=sent_total+? WHERE id=?').bind(o.amount,o.user_id);
 if(o.live){await e.DB.batch([paid,tot]);
  if(o.ref&&e.PAYMEGATE_API_KEY){const c=await e.DB.prepare('SELECT id FROM users WHERE ref=? AND creator=1 AND id!=? AND blocked=0').bind(o.ref,o.user_id).first();if(c)await e.DB.prepare('INSERT OR IGNORE INTO earnings(creator_id,order_id,amount,created) VALUES(?,?,?,?)').bind(c.id,id,o.amount*0.1,Date.now()).run();}
  await post(e,'live:'+o.live,{t:'gift',uid:u.id,name:u.name,amount:o.amount,msg:o.message,side:o.side,excl:o.excl});await alertOwner(e,'Money Alert',`$${o.amount} live gift from ${u.email}`);return 'live';}
 if(o.batch){const B=await e.DB.prepare('SELECT * FROM batches WHERE id=?').bind(o.batch).first(),rs=JSON.parse(B.recipients),each=B.amount_each;
  await e.DB.batch([paid,tot,e.DB.prepare("UPDATE batches SET status='paid' WHERE id=?").bind(B.id)]);
  // 2,000 per batch max (D1 chunks of 50). Millions need Cloudflare Queues - not built.
  for(let i=0;i<rs.length;i+=50)await e.DB.batch(rs.slice(i,i+50).map(n=>e.DB.prepare('INSERT INTO gifts(id,order_id,sender_id,amount,level,message,song,occasion,sender_name,created,photo,batch,rname) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)').bind(crypto.randomUUID().replace(/-/g,'').slice(0,16),id,u.id,each,level(each),B.message.replace(/\{name\}/g,()=>n),'','Company Gift',u.cname||u.name,Date.now(),u.clogo||'',B.id,n)));
  await alertOwner(e,'Money Alert',`Company batch $${o.amount} (${rs.length} gifts) from ${u.email}`);return 'batch';}
 const g=await fulfillGift(e,id);if(g&&o.dm)await e.DB.prepare('UPDATE gifts SET for_user=? WHERE id=?').bind(o.dm,g).run();if(g&&o.dm)await post(e,dmKey(o.user_id,o.dm),{t:'gift',from:u.id,giftId:g,level:level(o.amount)});return g;}
// Durable Object: one room per live (live:ID) or per friend pair (dm:A-B).
export class Room{constructor(s,e){this.s=s;this.e=e}
 bc(m){const j=JSON.stringify(m);for(const w of this.s.getWebSockets())try{w.send(j)}catch{}}
 top(st){return Object.values(st.fans||{}).sort((a,b)=>b.amt-a.amt)[0]}
 async fetch(r){if(new URL(r.url).pathname=='/event'){await this.event(await r.json());return new Response('ok')}
  const h=k=>r.headers.get(k),me={uid:+h('x-uid'),name:decodeURIComponent(h('x-name')),kind:h('x-kind'),host:h('x-host')=='1',key:h('x-key')};
  const [c,sv]=Object.values(new WebSocketPair());this.s.acceptWebSocket(sv);sv.serializeAttachment(me);
  if(me.kind=='live'){let st=await this.s.storage.get('st');if(!st){st={title:decodeURIComponent(h('x-title')),total:0,fans:{},log:[],pin:'',goal:null,battle:null};await this.s.storage.put('st',st)}
   const t=this.top(st);sv.send(JSON.stringify({t:'init',title:st.title,pin:st.pin,goal:st.goal,total:st.total,battle:st.battle,host:me.host,top:t&&t.name,log:st.log.slice(-30)}))}
  else{const l=await this.s.storage.list({prefix:'m:',reverse:true,limit:50});sv.send(JSON.stringify({t:'init',msgs:[...l.values()].reverse()}))}
  return new Response(null,{status:101,webSocket:c})}
 async event(ev){if(ev.t!='gift')return;const st=await this.s.storage.get('st');
  if(st){st.total+=ev.amount;const f=st.fans[ev.uid]||(st.fans[ev.uid]={name:ev.name,amt:0});f.amt+=ev.amount;if(st.battle&&ev.side)st.battle[ev.side]+=ev.amount;st.log.push({t:'gift',name:ev.name,amount:ev.amount});await this.s.storage.put('st',st);this.bc({...ev,total:st.total,top:this.top(st).name,battle:st.battle})}
  else await this.add({from:ev.from,kind:'gift',body:JSON.stringify({giftId:ev.giftId,level:ev.level})})}
 async add(m){const ts=Date.now(),id=ts+'-'+Math.random().toString(36).slice(2,6),x={id,ts,read:0,...m};await this.s.storage.put('m:'+id,x);this.bc({t:'msg',m:x})}
 async webSocketMessage(ws,raw){let m;try{m=JSON.parse(raw)}catch{return}const me=ws.deserializeAttachment();
  if(me.kind=='live'){const st=await this.s.storage.get('st');if(!st)return;
   if(m.t=='chat'&&m.text){const x={t:'chat',uid:me.uid,name:me.name,text:String(m.text).slice(0,200)};st.log=[...st.log,x].slice(-300);this.bc(x)}
   else if(m.t=='heart')this.bc({t:'heart'});
   else if(me.host){if(m.t=='pin'){st.pin=String(m.text||'').slice(0,200);this.bc({t:'pin',text:st.pin})}
    else if(m.t=='goal'){st.goal={target:+m.target||0,label:String(m.label||'').slice(0,100)};this.bc({t:'goal',goal:st.goal,total:st.total})}
    else if(m.t=='battle'){st.battle={A:0,B:0,nameA:String(m.nameA||'A').slice(0,30),nameB:String(m.nameB||'B').slice(0,30)};this.bc({t:'battle',battle:st.battle})}
    else if(m.t=='end'){const w=st.battle?(st.battle.A>=st.battle.B?st.battle.nameA:st.battle.nameB):null,tfn=Object.entries(st.fans).sort((a,b)=>b[1].amt-a[1].amt)[0];if(tfn)await this.e.DB.prepare('UPDATE users SET topfan_until=? WHERE id=?').bind(Date.now()+6048e5,+tfn[0]).run();
     // SAVED VIDEO: Cloudflare Stream recording is a TODO (lives.video_url). Chat + gift log is saved now.
     await this.e.DB.prepare('UPDATE lives SET ended=?,total=?,log=? WHERE id=?').bind(Date.now(),st.total,JSON.stringify(st.log),me.key.slice(5)).run();this.bc({t:'end',winner:w,total:st.total});this.s.getWebSockets().forEach(s=>{try{s.close(1000,'ended')}catch{}})}}
   await this.s.storage.put('st',st)}
  else{const [a,b]=me.key.slice(3).split('-').map(Number);
   if(m.t=='msg'){const k=m.kind,body=String(m.body||'');if(!((k=='text'&&body.length<=500)||(k=='voice'&&/^data:audio\//.test(body)&&body.length<250000)||(k=='photo'&&/^https:\/\//.test(body)&&body.length<500)||(k=='invite'&&body.length<300)))return;
    if(await this.e.DB.prepare('SELECT 1 x FROM blocks WHERE (a=? AND b=?) OR (a=? AND b=?)').bind(a,b,b,a).first())return ws.send(JSON.stringify({t:'err',text:'Blocked'}));
    await this.add({from:me.uid,kind:k,body});await this.e.DB.prepare('INSERT INTO dms(a,b,last,upd) VALUES(?,?,?,?) ON CONFLICT(a,b) DO UPDATE SET last=excluded.last,upd=excluded.upd').bind(a,b,k=='text'?body.slice(0,60):'['+k+']',Date.now()).run()}
   else if(m.t=='read'){const ids=[];for(const [k,v] of await this.s.storage.list({prefix:'m:',limit:200,reverse:true}))if(v.from!=me.uid&&!v.read){v.read=1;ids.push(v.id);await this.s.storage.put(k,v)}if(ids.length)this.bc({t:'read',ids})}}}
 webSocketClose(ws){try{ws.close()}catch{}}}
export default{async scheduled(ev,e,ctx){ctx.waitUntil(payout(e))},async fetch(r,e){const url=new URL(r.url),p=url.pathname,B=async()=>{try{return await r.json()}catch{return{}}};
 if(p.startsWith('/ws/')){if(r.headers.get('upgrade')!='websocket')return new Response('ws only',{status:426});const u=await auth(e,r);if(!u)return new Response('login',{status:401});
  const m=p.split('/'),h={'x-uid':String(u.id),'x-name':encodeURIComponent(u.name),Upgrade:'websocket'};let key;
  if(m[2]=='live'){const L=await e.DB.prepare('SELECT * FROM lives WHERE id=? AND ended IS NULL').bind(m[3]).first();if(!L)return new Response('no live',{status:404});key='live:'+L.id;h['x-kind']='live';h['x-host']=L.host_id==u.id?'1':'0';h['x-title']=encodeURIComponent(L.title);h['x-play']=L.playback_url?encodeURIComponent(L.playback_url):'';h['x-pub']=L.whip_url&&L.host_id==u.id?encodeURIComponent(L.whip_url):''}
  else{const pr=+m[3],f=await e.DB.prepare('SELECT 1 x FROM friends WHERE ok=1 AND ((a=? AND b=?) OR (a=? AND b=?))').bind(u.id,pr,pr,u.id).first(),bl=await e.DB.prepare('SELECT 1 x FROM blocks WHERE (a=? AND b=?) OR (a=? AND b=?)').bind(u.id,pr,pr,u.id).first();if(!f||bl)return new Response('not allowed',{status:403});key=dmKey(u.id,pr);h['x-kind']='dm'}
  h['x-key']=key;return room(e,key).fetch(new Request('https://room/ws',{headers:h}))}
 if(!p.startsWith('/api'))return new Response(html,{headers:{'content-type':'text/html;charset=utf-8'}});
 const now=Date.now();let m;
 if(p=='/api/register'){const b=await B();if(!b.name||!/^\S+@\S+$/.test(b.email||'')||!b.dob||(b.password||'').length<6)return J({error:'Name, email, date of birth and password (6+) required.'},400);
  const age=(now-new Date(b.dob))/315576e5;if(!(age>=13))return J({error:'ZORVA is for ages 13 and older.'},400);
  try{const x=await e.DB.prepare('INSERT INTO users(name,email,dob,photo,pass,created) VALUES(?,?,?,?,?,?)').bind(b.name,b.email.toLowerCase(),b.dob,b.photo||'',await sha(b.password),now).run();
   const nid=x.meta.last_row_id,iv=+b.inv;
   if(iv&&iv!==nid)await e.DB.batch([e.DB.prepare('UPDATE users SET invited_by=? WHERE id=?').bind(iv,nid),e.DB.prepare('INSERT OR IGNORE INTO follows(a,b) VALUES(?,?)').bind(nid,iv),e.DB.prepare("UPDATE users SET badges=badges||'INVITE ' WHERE id=? AND instr(badges,'INVITE')=0").bind(iv)]);
   return J({token:await mk(e,nid)});}catch{return J({error:'Email already registered. Try Login.'},409)}}
 if(p=='/api/login'){const b=await B();const u=await e.DB.prepare('SELECT * FROM users WHERE email=?').bind((b.email||'').toLowerCase()).first();
  if(!u)return J({error:'Wrong email or password. Forgot Password? Contact SupportZORVA@gmail.com'},401);
  if(u.blocked)return J({error:'Account blocked.'},403);if(u.locked_until>now)return J({error:'Too many tries. Rest 5 minutes, then try again. Need help? SupportZORVA@gmail.com'},429);
  if(await sha(b.password||'')!==u.pass){const f=u.fails+1;await e.DB.prepare('UPDATE users SET fails=?,locked_until=? WHERE id=?').bind(f>=5?0:f,f>=5?now+3e5:0,u.id).run();
   return J({error:f==1?'Try again, check password.':'Forgot Password? Contact SupportZORVA@gmail.com'},401)}
  await e.DB.prepare('UPDATE users SET fails=0 WHERE id=?').bind(u.id).run();return J({token:await mk(e,u.id)});}
 if(p=='/api/webhook/paymegate'){ // PAYMEGATE CONFIRMATION ONLY - the only way gifts unlock in live mode.
  try{const raw=await r.text();const b=JSON.parse(raw);const oid=b.order_id||b.orderId||b.metadata?.orderId||b.data?.order_id;if(oid&&(b.status=='paid'||b.status=='SUCCESS'||b.event=='checkout.paid'||b.type=='checkout.paid'))await fulfill(e,oid);return J({ok:1});}catch{return J({ok:1});}}
 if(p=='/api/webhook/alchemy'){ // ALCHEMY - SLEEPING, kept but never used. Returns ok so old URLs don't break.
  return J({ok:1,sleeping:true});}
 if(p.startsWith('/api/admin/')){const k=r.headers.get('cf-connecting-ip')||'x',f=await e.DB.prepare('SELECT * FROM admin_fail WHERE k=?').bind(k).first();
  if(f&&f.until>now)return J({error:'Locked 15 minutes.'},429);
  if(!e.ADMIN_CODE||r.headers.get('x-admin-code')!==e.ADMIN_CODE){const n=(f?f.n:0)+1;await e.DB.prepare('INSERT OR REPLACE INTO admin_fail(k,n,until) VALUES(?,?,?)').bind(k,n>=5?0:n,n>=5?now+9e5:0).run();if(n>=5)await alertOwner(e,'Fraud Alert','5 wrong admin codes from '+k);return J({error:'no'},403)}
  if(f)await e.DB.prepare('DELETE FROM admin_fail WHERE k=?').bind(k).run();
  if(p=='/api/admin/stats'){const d=864e5,s=async t=>(await e.DB.prepare("SELECT COALESCE(SUM(amount),0) s,COUNT(*) c FROM orders WHERE status='paid' AND created>?").bind(now-t).first());
   return J({today:await s(d),week:await s(7*d),month:await s(30*d),users:(await e.DB.prepare('SELECT * FROM users ORDER BY id DESC LIMIT 100').all()).results.map(({pass,...x})=>x),gifts:(await e.DB.prepare('SELECT id,amount,level,sender_name FROM gifts ORDER BY created DESC LIMIT 50').all()).results,alerts:(await e.DB.prepare('SELECT * FROM alerts ORDER BY id DESC LIMIT 50').all()).results});}
  if(p=='/api/admin/user'){const b=await B(),a=b.action,id=+b.id;
   if(a=='delete')await e.DB.prepare('DELETE FROM users WHERE id=?').bind(id).run();
   else await e.DB.prepare(a=='block'?'UPDATE users SET blocked=1 WHERE id=?':a=='unblock'?'UPDATE users SET blocked=0,warnings=0 WHERE id=?':'UPDATE users SET vip=1 WHERE id=?').bind(id).run();return J({ok:1});}
  if(p=='/api/admin/company'){const b=await B();await e.DB.prepare('UPDATE users SET company=1,cname=?,clogo=? WHERE id=?').bind(String(b.name||'').slice(0,80),/^https:\/\//.test(b.logo||'')?b.logo:'',+b.id).run();return J({ok:1});}
  if(p=='/api/admin/gift'){const b=await B();await e.DB.prepare('DELETE FROM gifts WHERE id=?').bind(String(b.id)).run();return J({ok:1});}
  if(p=='/api/admin/creator'){const b=await B();await e.DB.prepare('UPDATE users SET creator=1,ref=COALESCE(ref,?) WHERE id=?').bind(crypto.randomUUID().replace(/-/g,'').slice(0,8),+b.id).run();return J({ok:1});}
  return J({error:'unknown'},404);}
 const u=await auth(e,r);
 if(p=='/api/me'){if(!u)return J({user:null});const c=async s=>(await e.DB.prepare(s).bind(u.id).first()).c;return J({user:{id:u.id,name:u.name,photo:u.photo,vip:u.vip,tf:u.topfan_until>now,badges:u.badges||'',streak:u.streak||0,creator:u.creator,company:u.company,followers:await c('SELECT COUNT(*) c FROM follows WHERE b=?'),following:await c('SELECT COUNT(*) c FROM follows WHERE a=?')}});}
 if(!u)return J({error:'Please login.'},401);
 if(p=='/api/checkout'){const b=await B(),a=+b.amount;if(!isFinite(a)||a<1)return J({error:'Minimum $1.'},400);
  const song=/(youtu\.be\/|youtube\.com\/watch\?v=)[\w-]{11}/.test(b.song||'')?b.song:'';const king=b.king?1:0;if(king){const t=await e.DB.prepare('SELECT id FROM users WHERE blocked=0 AND sent_total>0 ORDER BY sent_total DESC LIMIT 1').first();if(!t||t.id!==u.id||a<1000)return J({error:'King gift: only the current Crown King, minimum $1,000.'},403)}
  const voice=/^data:audio\//.test(b.voice||'')&&b.voice.length<400000?b.voice:'',photo=/^https:\/\//.test(b.photo||'')?b.photo.slice(0,500):'',rem=/^\S+@\S+$/.test(b.receiver_email||'')?b.receiver_email:'',ref=/^\w{1,16}$/.test(b.ref||'')?b.ref:'';
  const id='ord_'+crypto.randomUUID().slice(0,12);
  await e.DB.prepare('INSERT INTO orders(id,user_id,amount,receiver,message,song,occasion,created,photo,voice,king,ref,receiver_email) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)').bind(id,u.id,a,String(b.receiver||'').slice(0,80),String(b.message||'').slice(0,1000),song,b.occasion||'',now,photo,voice,king,ref,rem).run();
  if(+b.dm){if(!await e.DB.prepare('SELECT 1 x FROM friends WHERE ok=1 AND ((a=? AND b=?) OR (a=? AND b=?))').bind(u.id,+b.dm,+b.dm,u.id).first())return J({error:'Private gifts are for friends only.'},403);await e.DB.prepare('UPDATE orders SET dm=? WHERE id=?').bind(+b.dm,id).run()}
  if(e.PAYMEGATE_API_KEY){const url=await paymegateCheckout(e,id,a,u.email);if(url)return J({payUrl:url,orderId:id});return J({error:'PayMeGate could not create checkout. Try again.'},502);}
  if(!e.ALCHEMY_KEY&&!e.PAYMEGATE_API_KEY)return J({demo:true,orderId:id});
  return J({error:'Alchemy sleeping - PayMeGate is MAIN.'},501);}
 if(p=='/api/demo/pay'){if(e.PAYMEGATE_API_KEY)return J({error:'Demo disabled in live mode.'},403);const b=await B();
  const o=await e.DB.prepare('SELECT user_id FROM orders WHERE id=?').bind(b.orderId).first();if(!o||o.user_id!==u.id)return J({error:'no'},403);
  const g=await fulfill(e,b.orderId);return g?J({giftId:g}):J({error:'Not payable.'},400);}
 if(p=='/api/gifts')return J((await e.DB.prepare('SELECT id,amount,level,occasion,created,opened_by FROM gifts WHERE sender_id=? ORDER BY created DESC').bind(u.id).all()).results);
 if(m=p.match(/^\/api\/g\/(\w+)$/)){const g=await e.DB.prepare('SELECT * FROM gifts WHERE id=?').bind(m[1]).first();if(!g)return J({error:'Gift not found'},404);
  if(g.for_user&&g.for_user!==u.id&&g.sender_id!==u.id)return J({error:'This gift is not for you.'},403);
  if(g.sender_id!==u.id){if(g.opened_by&&g.opened_by!==u.id)return J({error:'This gift is locked. It was already opened by its receiver.'},403);
   if(!g.opened_by)await e.DB.prepare('UPDATE gifts SET opened_by=?,opened_at=? WHERE id=?').bind(u.id,now,g.id).run();}
  const {order_id,opened_by,sender_id,...pub}=g;return J({gift:pub});}
 if(p=='/api/leaderboard')return J((await e.DB.prepare('SELECT id,name,photo,sent_total,(topfan_until>?) tf FROM users WHERE blocked=0 AND sent_total>0 ORDER BY sent_total DESC LIMIT 10').bind(now).all()).results);
 if(p=='/api/today'){const d=new Date().toISOString().slice(5,10);return J((await e.DB.prepare('SELECT id,name,photo FROM users WHERE substr(dob,6,5)=? AND blocked=0 LIMIT 50').bind(d).all()).results);}
 if(p=='/api/search'){const q='%'+(url.searchParams.get('q')||'')+'%';return J((await e.DB.prepare('SELECT id,name,photo,(topfan_until>?) tf FROM users WHERE blocked=0 AND (name LIKE ? OR email=?) LIMIT 20').bind(now,q,(url.searchParams.get('q')||'').toLowerCase()).all()).results);}
 if(p=='/api/follow'){const b=await B();await e.DB.prepare('INSERT OR IGNORE INTO follows(a,b) VALUES(?,?)').bind(u.id,+b.id).run();return J({ok:1});}
 if(p=='/api/report'){const b=await B(),k=b.kind=='live'?'live':'dm',n=(await e.DB.prepare("SELECT COUNT(*) c FROM alerts WHERE kind='Report Alert' AND body LIKE ? AND created>?").bind(`#${u.id} %`,now-36e5).first()).c;if(n>=10)return J({error:'Too many reports. Try later.'},429);
  const t=await e.DB.prepare('SELECT name,email FROM users WHERE id=?').bind(+b.uid).first();await alertOwner(e,'Report Alert',`#${u.id} ${u.email} reported #${+b.uid} ${t?t.name+' '+t.email:'?'} in ${k} chat${k=='live'?' '+String(b.liveId||'').slice(0,12):''}. Message (as submitted by reporter, unverified): ${String(b.text||'').slice(0,300)}`);return J({ok:1});}
 if(p=='/api/blocks')return J((await e.DB.prepare('SELECT b FROM blocks WHERE a=?').bind(u.id).all()).results.map(r=>r.b));
 if(p=='/api/ping'){await e.DB.prepare('UPDATE users SET seen=? WHERE id=?').bind(now,u.id).run();return J({ok:1});}
 if(p=='/api/online'){const x=await e.DB.prepare('SELECT seen FROM users WHERE id=?').bind(+url.searchParams.get('id')).first();return J({online:!!x&&x.seen>now-6e4});}
 if(p=='/api/block'){const b=await B();await e.DB.prepare('INSERT OR IGNORE INTO blocks(a,b) VALUES(?,?)').bind(u.id,+b.id).run();return J({ok:1});}
 if(p=='/api/chats')return J((await e.DB.prepare('SELECT users.id,users.name,dms.last,dms.upd FROM dms JOIN users ON users.id=CASE WHEN dms.a=? THEN dms.b ELSE dms.a END WHERE dms.a=? OR dms.b=? ORDER BY dms.upd DESC').bind(u.id,u.id,u.id).all()).results);
 if(p=='/api/live'){const b=await B(),id=crypto.randomUUID().slice(0,8),title=String(b.title||'Live').slice(0,80),vi=await newInput(e,title);await e.DB.prepare('INSERT INTO lives(id,host_id,title,started,live_uid,whip_url,playback_url,rtmps_url,stream_key) VALUES(?,?,?,?,?,?,?,?,?)').bind(id,u.id,title,now,vi?vi.uid:null,vi?vi.whip:null,vi?vi.hls:null,vi?vi.rtmps:null,vi?vi.key:null).run();return J({id,video:!!vi});}
 if(p=='/api/live/info'){const L=await e.DB.prepare('SELECT * FROM lives WHERE id=?').bind(url.searchParams.get('id')).first();if(!L)return J({error:'Live not found'},404);
  const o={id:L.id,title:L.title,live:!L.ended,video:!!(L.playback_url||L.whip_url),playback_url:L.playback_url||'',iframe:(L.playback_url||'').replace('/manifest/video.m3u8','/iframe')};
  if(L.host_id===u.id)Object.assign(o,{host:true,whip_url:L.whip_url,rtmps_url:L.rtmps_url,stream_key:L.stream_key,live_uid:L.live_uid});return J(o);}
 if(p=='/api/lives')return J((await e.DB.prepare('SELECT lives.id,lives.title,users.name host FROM lives JOIN users ON users.id=lives.host_id WHERE lives.ended IS NULL ORDER BY lives.started DESC LIMIT 30').all()).results);
 if(p=='/api/live/gift'){const b=await B(),a=+b.amount,L=await e.DB.prepare('SELECT l.id,h.ref hr,h.creator hc FROM lives l JOIN users h ON h.id=l.host_id WHERE l.id=? AND l.ended IS NULL').bind(b.liveId).first();if(!L||!isFinite(a)||a<1)return J({error:'Live not found or bad amount.'},400);
  const id='ord_'+crypto.randomUUID().slice(0,12);await e.DB.prepare('INSERT INTO orders(id,user_id,amount,message,occasion,created,live,side,excl,ref) VALUES(?,?,?,?,?,?,?,?,?,?)').bind(id,u.id,a,String(b.message||'').slice(0,100),'Live',now,L.id,b.side==='B'?'B':'A',b.excl?1:0,L.hc?L.hr:'').run();
  if(e.PAYMEGATE_API_KEY){const url=await paymegateCheckout(e,id,a,u.email);if(url)return J({payUrl:url,orderId:id});return J({error:'PayMeGate could not create checkout. Try again.'},502);}
  return (!e.ALCHEMY_KEY&&!e.PAYMEGATE_API_KEY)?J({demo:true,orderId:id}):J({error:'Alchemy sleeping - PayMeGate is MAIN.'},501);}
 if(p=='/api/daily'){const today=new Date().toISOString().slice(0,10),y=new Date(now-864e5).toISOString().slice(0,10);if(u.last_daily===today)return J({error:'Come back tomorrow for your next Lucky Gift!'},429);
  const s=u.last_daily===y?u.streak+1:1;await e.DB.prepare("UPDATE users SET streak=?,last_daily=?,badges=CASE WHEN ?>=7 AND instr(badges,'ZORVA KING')=0 THEN badges||'ZORVA KING ' ELSE badges END WHERE id=?").bind(s,today,s,u.id).run();
  const L=['You are loved 💛','Today is your day 👑','Someone is thinking of you ✨','Gold is coming your way 🌟'];return J({streak:s,badge:s>=7,gift:{id:crypto.randomUUID().replace(/-/g,'').slice(0,16),level:'DAILY LUCKY GIFT',message:L[Math.floor(Math.random()*4)],sender_name:'ZORVA',amount:20}});}
 if(p=='/api/company'){if(!u.company)return J({error:'Not a company account. Ask the owner to approve your company.'},403);return J({name:u.cname,batches:(await e.DB.prepare('SELECT id,amount_each,n,status FROM batches WHERE owner_id=? ORDER BY created DESC LIMIT 30').bind(u.id).all()).results});}
 if(p=='/api/company/batch'){if(!u.company)return J({error:'no'},403);const b=await B(),a=+b.amount,rs=String(b.names||'').split('\n').map(s=>s.trim().slice(0,80)).filter(Boolean).slice(0,2000);if(!rs.length||!isFinite(a)||a<1)return J({error:'Need an amount and at least 1 name.'},400);
  const bid='bat_'+crypto.randomUUID().slice(0,10),oid='ord_'+crypto.randomUUID().slice(0,12);
  await e.DB.batch([e.DB.prepare('INSERT INTO batches(id,owner_id,amount_each,n,message,recipients,created) VALUES(?,?,?,?,?,?,?)').bind(bid,u.id,a,rs.length,String(b.message||'').slice(0,500),JSON.stringify(rs),now),e.DB.prepare('INSERT INTO orders(id,user_id,amount,message,occasion,created,batch) VALUES(?,?,?,?,?,?,?)').bind(oid,u.id,a*rs.length,'','Company Gift',now,bid)]);
  if(e.PAYMEGATE_API_KEY){const url=await paymegateCheckout(e,oid,a*rs.length,u.email);if(url)return J({payUrl:url,orderId:oid});return J({error:'PayMeGate could not create checkout. Try again.'},502);}
  return (!e.ALCHEMY_KEY&&!e.PAYMEGATE_API_KEY)?J({demo:true,orderId:oid}):J({error:'Alchemy sleeping - PayMeGate is MAIN.'},501);}
 if(p=='/api/company/links'){if(!u.company)return J({error:'no'},403);return new Response((await e.DB.prepare('SELECT rname,id FROM gifts WHERE batch=? AND sender_id=?').bind(url.searchParams.get('batch'),u.id).all()).results.map(r=>`${r.rname},${url.origin}/#g=${r.id}`).join('\n'),{headers:{'content-type':'text/plain'}});}
 if(p=='/api/fav'){const b=await B(),x=await e.DB.prepare('DELETE FROM favs WHERE u=? AND f=?').bind(u.id,+b.id).run();if(!x.meta.changes)await e.DB.prepare('INSERT INTO favs(u,f) VALUES(?,?)').bind(u.id,+b.id).run();return J({ok:1});}
 if(p=='/api/favs')return J((await e.DB.prepare('SELECT id,name,substr(dob,6,5) md FROM users WHERE id IN (SELECT f FROM favs WHERE u=?)').bind(u.id).all()).results);
 if(p=='/api/history')return J((await e.DB.prepare('SELECT id,amount,occasion,status,created FROM orders WHERE user_id=? ORDER BY created DESC LIMIT 50').bind(u.id).all()).results);
 if(p=='/api/friend'){const b=await B();await e.DB.prepare('INSERT OR IGNORE INTO friends(a,b) VALUES(?,?)').bind(u.id,+b.id).run();return J({ok:1});}
 if(p=='/api/friend/accept'){const b=await B();await e.DB.prepare('UPDATE friends SET ok=1 WHERE a=? AND b=?').bind(+b.id,u.id).run();return J({ok:1});}
 if(p=='/api/friends')return J({incoming:(await e.DB.prepare('SELECT users.id,users.name FROM friends JOIN users ON users.id=friends.a WHERE friends.b=? AND friends.ok=0').bind(u.id).all()).results,list:(await e.DB.prepare('SELECT id,name FROM users WHERE id IN (SELECT b FROM friends WHERE a=? AND ok=1 UNION SELECT a FROM friends WHERE b=? AND ok=1)').bind(u.id,u.id).all()).results});
 if(p=='/api/creator'){if(!u.creator)return J({error:'You are not a creator yet. The owner approves creators.'},403);const d=864e5,t0=new Date().setUTCHours(0,0,0,0),n=new Date(),ms=Date.UTC(n.getUTCFullYear(),n.getUTCMonth(),1),nx=new Date(ms);nx.setUTCMonth(nx.getUTCMonth()+1);
  const S=async(a,c)=>await e.DB.prepare('SELECT COALESCE(SUM(amount),0) s,COUNT(*) c FROM earnings WHERE creator_id=? AND created>=? AND created<?').bind(u.id,a,c).first(),Q=async(w,v)=>(await e.DB.prepare('SELECT COALESCE(SUM(amount),0) s FROM earnings WHERE creator_id=? AND paid=0 AND created'+w+'?').bind(u.id,v).first()).s;
  return J({ref:u.ref,today:await S(t0,now+1),yesterday:await S(t0-d,t0),week:await S(now-7*d,now+1),total:await S(0,now+1),pending:await Q('>=',ms),available:await Q('<',ms),next:nx.toISOString().slice(0,10),history:(await e.DB.prepare("SELECT strftime('%Y-%m',created/1000,'unixepoch') m,SUM(amount) s FROM earnings WHERE creator_id=? AND paid=1 GROUP BY m").bind(u.id).all()).results});}
 if(p=='/api/report-fraud'){const b=await B();return J({message:await warn(e,u,b.reason||'reported')});}
 return J({error:'not found'},404);}};
export class Room {}
