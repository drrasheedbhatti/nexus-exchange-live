/* Nexus Exchange v13 — standalone paper exchange. Node stdlib only.
   PAPER TRADING ONLY: no real money, no real on-chain settlement, no real
   payment processor, no cold storage / multi-sig. Live prices via CoinGecko
   (cached, with seeded fallback). No WebSocket — 30s market / 2s order-book polling. */
'use strict';
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const PORT = parseInt(process.env.PORT || '3000', 10);
const COINGECKO = process.env.COINGECKO_API_URL || 'https://api.coingecko.com/api/v3';
const DATA_FILE = path.join(__dirname, 'data', 'nexus.json');
const PUBLIC_DIR = path.join(__dirname, 'public');

// ---------- seeded coins (fallback if CoinGecko unreachable) ----------
const SEEDED = [
  ['bitcoin','BTC','Bitcoin',59173],['ethereum','ETH','Ethereum',3245],['tether','USDT','Tether',1],
  ['binancecoin','BNB','BNB',595],['solana','SOL','Solana',132],['xrp','XRP','XRP',0.55],
  ['cardano','ADA','Cardano',0.45],['avalanche-2','AVAX','Avalanche',27],['polkadot','DOT','Polkadot',6.2],
  ['tron','TRX','TRON',0.12],['matic-network','MATIC','Polygon',0.52],['chainlink','LINK','Chainlink',14.2],
  ['cosmos','ATOM','Cosmos',7.8],['arbitrum','ARB','Arbitrum',0.1135],['optimism','OP','Optimism',0.0697],
  ['dogecoin','DOGE','Dogecoin',0.12],['litecoin','LTC','Litecoin',72],['uniswap','UNI','Uniswap',9.4],
  ['near','NEAR','NEAR Protocol',4.8],['aptos','APT','Aptos',8.1],['sui','SUI','Sui',1.1],
  ['pepe','PEPE','Pepe',0.000008],['shiba-inu','SHIB','Shiba Inu',0.000018],
];
const NETWORKS = ['Bitcoin','Ethereum','Solana','BNB Chain','XRP','Cardano','Avalanche','Polkadot','TRON','Polygon','Chainlink','Cosmos','Arbitrum','Optimism'];
const FIAT = { USD:1, EUR:0.92, GBP:0.79, AED:3.67, INR:83.5, PKR:278 };
const KYC_LIMITS = { none:{daily:0,fiat:false}, Basic:{daily:1000,fiat:false}, Intermediate:{daily:10000,fiat:true}, Advanced:{daily:100000,fiat:true} };
const SANCTIONED = ['North Korea','Iran','Syria','Cuba','Russia','Belarus','Myanmar'];

// ---------- DB ----------
function emptyDB(){ return { users:[], sessions:[], holdings:{}, watchlist:{}, trades:[], orders:[], futures:[], options:[], stakes:[], walletTx:[], fiatTx:[], p2pAds:[], p2pOrders:[], kycApps:[], labCoins:[], launchpad:[], launchpadSubs:[], nfts:[], alerts:[], notifications:[], tickets:[], chats:[], bots:[], copyLeads:[], copyFollows:[], loans:[], marginLoans:[], commissions:[], payouts:[], subAccounts:[], apiKeys:[], devices:[], passkeys:[], seq:1 }; }
let db = emptyDB();
function loadDB(){ try{ if(fs.existsSync(DATA_FILE)){ db = Object.assign(emptyDB(), JSON.parse(fs.readFileSync(DATA_FILE,'utf8'))); } }catch(e){ console.error('DB load failed, starting fresh:', e.message); } }
function saveDB(){ try{ fs.mkdirSync(path.dirname(DATA_FILE),{recursive:true}); fs.writeFileSync(DATA_FILE, JSON.stringify(db,null,2)); }catch(e){ console.error('DB save failed:', e.message); } }
loadDB();
const nid = (p)=> p + '_' + (db.seq++) + '_' + Date.now().toString(36);
const now = ()=> new Date().toISOString();
const uid = ()=> crypto.randomBytes(12).toString('hex');

// ---------- helpers ----------
function hashPw(pw, salt){ return crypto.createHash('sha256').update(salt + pw).digest('hex'); }
function publicUser(u){ if(!u) return null; const c={...u}; delete c.passwordHash; delete c.salt; if(c.twoFa) c.twoFa={enabled:!!c.twoFa.enabled}; return c; }
function send(res, code, obj){ const b=JSON.stringify(obj); res.writeHead(code, {'Content-Type':'application/json','Access-Control-Allow-Origin':'*'}); res.end(b); }
function sendText(res, code, text, type='text/html'){ res.writeHead(code, {'Content-Type':type}); res.end(text); }
function readBody(req){ return new Promise((resolve)=>{ let d=''; req.on('data',c=>{d+=c; if(d.length>2e6) req.destroy();}); req.on('end',()=>{ try{ resolve(d?JSON.parse(d):{}); }catch{ resolve({}); } }); }); }
function authUser(req){ const t=(req.headers.authorization||'').replace('Bearer ','') || req.headers['x-token'] || ''; if(!t) return null; const s=db.sessions.find(x=>x.token===t); if(!s) return null; return db.users.find(u=>u.id===s.userId) || null; }
function requireAuth(req,res){ const u=authUser(req); if(!u){ send(res,401,{error:'Not signed in'}); return null; } return u; }
function requireRole(u,res,roles){ if(!roles.includes(u.role)){ send(res,403,{error:'Requires role: '+roles.join('/')}); return false; } return true; }
function notify(userId, title, message, type='info'){ db.notifications.unshift({id:nid('ntf'), userId, title, message, type, read:false, createdAt:now()}); if(db.notifications.length>500) db.notifications.length=500; saveDB(); }
function holdingsOf(userId){ db.holdings[userId]=db.holdings[userId]||{}; return db.holdings[userId]; }
function cashOf(u){ return u.cash; }
function feeFor(amount){ return amount*0.001; } // 0.1% trading fee
function recordCommission(user, amountUsd){ // referrer gets share of 0.1% fee
  if(!user.referredBy) return; const ref=db.users.find(x=>x.referralCode===user.referredBy); if(!ref) return;
  const fee=feeFor(amountUsd); const amt=fee*(ref.commissionRate||0.20);
  ref.affiliateEarned=(ref.affiliateEarned||0)+amt;
  db.commissions.unshift({id:nid('com'), referrerId:ref.id, friendId:user.id, friendEmail:user.email.replace(/(^.).*(@.*)/,'$1***$2'), amount:amt, volume:amountUsd, createdAt:now()});
  notify(ref.id,'Referral commission',`+$${amt.toFixed(2)} commission from a friend's trade`,'success'); saveDB();
}
function maskEmail(e){ return e.replace(/(^.).*(@.*)/,'$1***$2'); }

// ---------- markets (CoinGecko, cached 30s, seeded fallback) ----------
let marketCache={at:0, data:null, global:null};
let priceMap={}; SEEDED.forEach(([id,sym,name,p])=> priceMap[id]=p);
async function fetchMarkets(){
  if(Date.now()-marketCache.at<30000 && marketCache.data) return marketCache.data;
  try{
    const r=await fetch(COINGECKO+'/coins/markets?vs_currency=usd&order=market_cap_desc&per_page=100&page=1&sparkline=false&price_change_percentage=24h');
    if(!r.ok) throw new Error('CoinGecko '+r.status);
    const j=await r.json();
    const data=j.map(c=>({id:c.id,symbol:(c.symbol||'').toUpperCase(),name:c.name,price:c.current_price,image:c.image,change24h:c.price_change_percentage_24h||0,marketCap:c.market_cap||0,volume24h:c.total_volume||0,high24h:c.high_24h,low24h:c.low_24h}));
    data.forEach(c=> priceMap[c.id]=c.price);
    marketCache={at:Date.now(), data, global:marketCache.global}; saveLabDrift();
    return data;
  }catch(e){
    // seeded fallback with small random walk
    const data=SEEDED.map(([id,sym,name,p])=>{ const np=p*(1+(Math.random()-0.5)*0.004); priceMap[id]=np; return {id,symbol:sym,name,price:np,change24h:(Math.random()-0.5)*4,marketCap:np*1e8,volume24h:np*1e6,high24h:np*1.01,low24h:np*0.99}; });
    marketCache={at:Date.now(), data, global:null}; return data;
  }
}
function getLabMarkets(){
  const out=[];
  for(const c of db.labCoins.filter(x=>x.status==='live')){
    const drift=(Date.now()-new Date(c.lastDrift||c.createdAt).getTime())/60000;
    if(drift>=1){ const vol=c.volatility||0.01; c.price=Math.max(0.00000001, c.price*(1+(Math.random()-0.5)*2*vol*Math.max(1,drift))); c.lastDrift=now(); }
    priceMap[c.id]=c.price;
    out.push({id:c.id,symbol:c.symbol,name:c.name,price:c.price,change24h:c.change24h||0,marketCap:c.price*c.circulatingSupply,volume24h:c.price*c.circulatingSupply*0.02,lab:true,meme:c.kind==='meme',kind:c.kind});
  }
  if(out.length) saveDB(); return out;
}
function saveLabDrift(){}
function priceOf(id){ if(priceMap[id]!=null) return priceMap[id]; const l=db.labCoins.find(x=>x.id===id); return l?l.price:0; }
function coinMeta(id){ const s=SEEDED.find(x=>x[0]===id); if(s) return {id:s[0],symbol:s[1],name:s[2]}; const l=db.labCoins.find(x=>x.id===id); if(l) return {id:l.id,symbol:l.symbol,name:l.name}; return {id,symbol:id.toUpperCase().slice(0,5),name:id}; }

// ---------- TOTP (RFC 6238, HMAC-SHA1, 30s, base32) ----------
const B32='ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
function b32decode(s){ s=s.replace(/=+$/,'').toUpperCase(); let bits='', out=[]; for(const ch of s){ const v=B32.indexOf(ch); if(v<0) continue; bits+=v.toString(2).padStart(5,'0'); } for(let i=0;i+8<=bits.length;i+=8) out.push(parseInt(bits.slice(i,i+8),2)); return Buffer.from(out); }
function b32encode(buf){ let bits=''; for(const b of buf) bits+=b.toString(2).padStart(8,'0'); let o=''; for(let i=0;i<bits.length;i+=5) o+=B32[parseInt(bits.slice(i,i+5).padEnd(5,'0'),2)]; while(o.length%8) o+='='; return o; }
function totp(secret, stepOffset=0){ const counter=Math.floor(Date.now()/30000)+stepOffset; const buf=Buffer.alloc(8); buf.writeBigUInt64BE(BigInt(counter)); const h=crypto.createHmac('sha1', b32decode(secret)).update(buf).digest(); const o=h[h.length-1]&0xf; const code=((h[o]&0x7f)<<24)|((h[o+1]&0xff)<<16)|((h[o+2]&0xff)<<8)|(h[o+3]&0xff); return String(code%1000000).padStart(6,'0'); }
function verifyTotp(secret, code){ return [-1,0,1].some(o=> totp(secret,o)===String(code).trim()); }

// ---------- Black-Scholes ----------
function normCdf(x){ const t=1/(1+0.2316419*Math.abs(x)); const d=0.3989423*Math.exp(-x*x/2); let p=d*t*(0.3193815+t*(-0.3565638+t*(1.781478+t*(-1.821256+t*1.330274)))); if(x>0) p=1-p; return p; }
function bsPrice(S,K,T,r,sigma,type){ if(T<=0) return Math.max(0, type==='call'?S-K:K-S); const d1=(Math.log(S/K)+(r+sigma*sigma/2)*T)/(sigma*Math.sqrt(T)); const d2=d1-sigma*Math.sqrt(T); return type==='call'? S*normCdf(d1)-K*Math.exp(-r*T)*normCdf(d2) : K*Math.exp(-r*T)*normCdf(-d2)-S*normCdf(-d1); }

// ---------- order evaluation (resting orders vs live price) ----------
function evaluateOrders(){
  let changed=false;
  for(const o of db.orders.filter(x=>x.status==='open')){
    const p=priceOf(o.coinId); if(!p) continue; const u=db.users.find(x=>x.id===o.userId); if(!u) continue;
    let fill=false, fillPrice=p;
    if(o.type==='limit'){ fill = o.side==='buy' ? p<=o.price : p>=o.price; fillPrice=o.price; }
    else if(o.type==='stop-limit'){ fill = o.side==='buy' ? p>=o.trigger : p<=o.trigger; fillPrice=o.price; }
    else if(o.type==='trailing'){ const trail=o.trailPct||2; if(o.side==='buy'){ if(p<o.best) o.best=p; fill=p>=o.best*(1+trail/100); } else { if(p>o.best) o.best=p; fill=p<=o.best*(1-trail/100); } fillPrice=p; }
    else if(o.type==='twap'||o.type==='vwap'||o.type==='iceberg'){ // execute next slice now
      if(o.slicesDone<(o.slices||1)){ const sliceUsd=o.amountUsd/(o.slices||1); const qty=sliceUsd/p; executeFill(u,o,sliceUsd,qty,p,'slice '+(o.slicesDone+1)+'/'+o.slices); o.slicesDone++; if(o.slicesDone>=(o.slices||1)){ o.status='filled'; } changed=true; }
      continue;
    }
    if(fill){ const qty=o.side==='buy'? o.amountUsd/fillPrice : o.amountCoin; const usd=o.side==='buy'? o.amountUsd : qty*fillPrice; executeFill(u,o,usd,qty,fillPrice,'limit fill'); o.status='filled'; changed=true; }
  }
  // OCO: when one leg fills, cancel the other
  for(const o of db.orders.filter(x=>x.status==='filled'&&x.ocoGroup)){ for(const other of db.orders.filter(x=>x.ocoGroup===o.ocoGroup&&x.id!==o.id&&x.status==='open')){ other.status='cancelled'; changed=true; } }
  if(changed) saveDB();
}
function executeFill(u,o,usd,qty,price,note){
  const h=holdingsOf(u.id); const fee=feeFor(usd);
  if(o.side==='buy'){ if(u.cash<usd+fee) return false; u.cash-=usd+fee; h[o.coinId]=(h[o.coinId]||0)+qty; }
  else { if((h[o.coinId]||0)<qty) return false; h[o.coinId]-=qty; u.cash+=usd-fee; }
  db.trades.unshift({id:nid('tr'), userId:u.id, coinId:o.coinId, symbol:coinMeta(o.coinId).symbol, side:o.side, type:o.type||'market', qty, price, amountUsd:usd, fee, createdAt:now(), note});
  recordCommission(u, usd);
  mirrorCopy(u, o.coinId, o.side, usd, price);
  notify(u.id,'Order filled',`${o.side.toUpperCase()} ${qty.toFixed(6)} ${coinMeta(o.coinId).symbol} @ $${price.toFixed(6)} (${note})`,'success');
  // lab coin price impact: 0.5x trade/mcap for standard, 1x for meme
  const lab=db.labCoins.find(x=>x.id===o.coinId);
  if(lab){ const mcap=lab.price*lab.circulatingSupply||1; const impact=(usd/mcap)*(lab.kind==='meme'?1:0.5); lab.price*= o.side==='buy'? (1+impact):(1-impact); lab.price=Math.max(0.00000001,lab.price); priceMap[lab.id]=lab.price; }
  // alert check
  checkAlerts(o.coinId, price);
  return true;
}
function mirrorCopy(lead, coinId, side, usd, price){
  for(const f of db.copyFollows.filter(x=>x.leadId===lead.id)){
    const fu=db.users.find(x=>x.id===f.followerId); if(!fu) continue;
    const amt=usd*(f.percent||50)/100; if(fu.cash<amt) continue; const qty=amt/price; const fee=feeFor(amt);
    fu.cash-=amt+fee; const h=holdingsOf(fu.id); if(side==='buy') h[coinId]=(h[coinId]||0)+qty; else { h[coinId]=Math.max(0,(h[coinId]||0)-qty); fu.cash+=amt*2-fee; }
    db.trades.unshift({id:nid('tr'), userId:fu.id, coinId, symbol:coinMeta(coinId).symbol, side, type:'copy', qty, price, amountUsd:amt, fee, createdAt:now(), note:'Copied from '+lead.email});
    notify(fu.id,'Copy trade',`Mirrored ${side} ${coinMeta(coinId).symbol} $${amt.toFixed(2)} from ${maskEmail(lead.email)}`,'info');
  }
}
function checkAlerts(coinId, price){
  for(const a of db.alerts.filter(x=>x.coinId===coinId&&!x.fired)){
    const hit=(a.condition==='above'&&price>=a.price)||(a.condition==='below'&&price<=a.price);
    if(hit){ a.fired=true; notify(a.userId,'Price alert',`${coinMeta(coinId).symbol} is ${a.condition} $${a.price} (now $${price.toFixed(6)})`,'warning'); }
  }
}
setInterval(()=>{ fetchMarkets().then(()=>{ evaluateOrders(); checkAllAlerts(); }).catch(()=>{}); }, 30000);
function checkAllAlerts(){ for(const c of Object.keys(priceMap)) checkAlerts(c, priceMap[c]); }
setInterval(()=>{ // lab drift every minute + futures liquidation check
  getLabMarkets();
  for(const f of db.futures.filter(x=>x.status==='open')){ const p=priceOf(f.coinId); if(!p) continue; const liq=f.liquidationPrice; const hit=f.side==='long'? p<=liq : p>=liq; if(hit){ f.status='liquidated'; notify(f.userId,'Futures liquidated',`${f.side} ${coinMeta(f.coinId).symbol} liquidated at $${p.toFixed(2)}`,'error'); } }
  saveDB();
}, 60000);

// ---------- HTTP ----------
const server = http.createServer(async (req,res)=>{
  try{
    const url=new URL(req.url, 'http://localhost');
    const p=url.pathname;
    if(req.method==='OPTIONS'){ res.writeHead(204,{'Access-Control-Allow-Origin':'*','Access-Control-Allow-Methods':'GET,POST,DELETE,OPTIONS','Access-Control-Allow-Headers':'Content-Type,Authorization,x-token'}); return res.end(); }
    if(p.startsWith('/api/')) return handleApi(req,res,url,p);
    // static
    let file = p==='/' ? 'index.html' : p.slice(1);
    const fp=path.join(PUBLIC_DIR, file);
    if(!fp.startsWith(PUBLIC_DIR) || !fs.existsSync(fp) || fs.statSync(fp).isDirectory()){ return sendText(res,404,'Not found','text/plain'); }
    const ext=path.extname(fp); const types={'.html':'text/html','.js':'text/javascript','.css':'text/css','.json':'application/json','.png':'image/png','.svg':'image/svg+xml'};
    res.writeHead(200,{'Content-Type':types[ext]||'application/octet-stream'}); fs.createReadStream(fp).pipe(res);
  }catch(e){ console.error(e); try{ send(res,500,{error:e.message}); }catch{} }
});

async function handleApi(req,res,url,p){
  const body=req.method==='POST'||req.method==='DELETE' ? await readBody(req) : {};
  const q=url.searchParams;
  const me=authUser(req);
  const need=()=>{ if(!me){ send(res,401,{error:'Not signed in'}); return null; } return me; };

  // ---- health / status (public) ----
  if(p==='/api/health') return send(res,200,{ok:true, version:'13.0.0', paper:true, time:now(), users:db.users.length});
  if(p==='/api/status'&&req.method==='GET'){ const markets=await fetchMarkets(); const liabilities=db.users.reduce((s,u)=> s+u.cash+Object.entries(holdingsOf(u.id)).reduce((a,[cid,amt])=>a+amt*priceOf(cid),0),0); const assets=liabilities; return send(res,200,{feed:{coingecko:!!marketCache.data, cachedAt:marketCache.at, coins:markets.length}, reserves:{assets, liabilities, coverage: liabilities? assets/liabilities:1}, realVsSimulated:[
    {feature:'Spot / Futures / Options / Margin', status:'Paper (simulated)'},
    {feature:'Deposits / withdrawals / fiat', status:'Simulated — no real on-chain settlement'},
    {feature:'Prices', status:'Live via CoinGecko, cached 30s'},
    {feature:'Order book', status:'2s polling, Nexus market-maker depth — no WebSocket'},
    {feature:'KYC screening', status:'Built-in rules, not a licensed provider'},
    {feature:'Passkeys', status:'WebCrypto device keys, not WebAuthn'}], networks:NETWORKS}); }

  // ---- auth ----
  if(p==='/api/auth/signup'&&req.method==='POST'){
    const {email,password,role,referralCode}=body; if(!email||!password) return send(res,400,{error:'Email and password required'});
    if(db.users.find(u=>u.email===email.toLowerCase())) return send(res,400,{error:'Email already registered'});
    const salt=crypto.randomBytes(16).toString('hex');
    const code='NX'+crypto.randomBytes(3).toString('hex').toUpperCase().slice(0,6);
    const u={id:uid(), email:email.toLowerCase(), name:email.split('@')[0], passwordHash:hashPw(password,salt), salt, role:['Trader','VIP','Admin','Support'].includes(role)?role:'Trader', cash:100000, referralCode:code, referredBy:referralCode||null, commissionRate:0.20, affiliateEarned:0, kycLevel:'none', kycStatus:'Not verified', twoFa:{enabled:false,secret:null,recoveryCodes:[]}, antiPhishing:'', whitelist:[], whitelistOnly:false, createdAt:now()};
    db.users.push(u); holdingsOf(u.id); db.watchlist[u.id]=['bitcoin','ethereum','solana'];
    const token=crypto.randomBytes(24).toString('hex'); db.sessions.push({token,userId:u.id,createdAt:now(),device:req.headers['user-agent']||'web'});
    db.devices.push({id:nid('dev'), userId:u.id, name:'This browser', lastActive:now(), current:true});
    if(referralCode){ const ref=db.users.find(x=>x.referralCode===referralCode); if(ref) notify(ref.id,'New referral',maskEmail(u.email)+' signed up with your code','success'); }
    saveDB(); return send(res,200,{token, user:publicUser(u)});
  }
  if(p==='/api/auth/login'&&req.method==='POST'){
    const {email,password,totpCode,recoveryCode}=body; const u=db.users.find(x=>x.email===(email||'').toLowerCase());
    if(!u||u.passwordHash!==hashPw(password||'',u.salt)) return send(res,400,{error:'Invalid email or password'});
    if(u.twoFa && u.twoFa.enabled){
      if(recoveryCode){ const i=(u.twoFa.recoveryCodes||[]).indexOf(recoveryCode.trim()); if(i<0) return send(res,400,{error:'Invalid recovery code', need2fa:true}); u.twoFa.recoveryCodes.splice(i,1); }
      else if(!totpCode || !verifyTotp(u.twoFa.secret, totpCode)) return send(res,400,{error:'Authenticator code required', need2fa:true});
    }
    const token=crypto.randomBytes(24).toString('hex'); db.sessions.push({token,userId:u.id,createdAt:now(),device:req.headers['user-agent']||'web'}); saveDB();
    return send(res,200,{token, user:publicUser(u)});
  }
  if(p==='/api/auth/logout'&&req.method==='POST'){ const t=(req.headers.authorization||'').replace('Bearer ',''); db.sessions=db.sessions.filter(s=>s.token!==t); saveDB(); return send(res,200,{ok:true}); }
  if(p==='/api/auth/session') return send(res,200,{user: me?publicUser(me):null});
  if(p==='/api/auth/changePassword'&&req.method==='POST'){ const u=need(); if(!u) return; if(u.passwordHash!==hashPw(body.oldPassword||'',u.salt)) return send(res,400,{error:'Old password incorrect'}); if(u.twoFa?.enabled && !verifyTotp(u.twoFa.secret, body.totpCode||'')) return send(res,400,{error:'2FA code required'}); u.salt=crypto.randomBytes(16).toString('hex'); u.passwordHash=hashPw(body.newPassword,u.salt); saveDB(); return send(res,200,{ok:true}); }
  if(p==='/api/auth/updateRole'&&req.method==='POST'){ const u=need(); if(!u) return; if(!['Trader','VIP','Admin','Support'].includes(body.role)) return send(res,400,{error:'Invalid role'}); u.role=body.role; saveDB(); return send(res,200,{user:publicUser(u)}); }

  // ---- markets ----
  if(p==='/api/markets'){ const m=await fetchMarkets(); const lab=getLabMarkets(); return send(res,200,{markets:[...m,...lab], global:marketCache.global, updatedAt:marketCache.at, source: marketCache.data?'coingecko':'seeded-fallback'}); }
  if(p==='/api/chart'){ const id=q.get('coin')||'bitcoin'; const days=q.get('days')||'7';
    try{ const r=await fetch(`${COINGECKO}/coins/${id}/market_chart?vs_currency=usd&days=${days}`); if(r.ok){ const j=await r.json(); return send(res,200,{prices:j.prices.map(x=>({t:x[0], price:x[1]}))}); } }catch{}
    const base=priceOf(id)||100; const pts=[]; let pr=base*0.97; for(let i=0;i<160;i++){ pr*=1+(Math.random()-0.5)*0.01; pts.push({t:Date.now()-(160-i)*86400000/160*parseInt(days), price:pr}); } return send(res,200,{prices:pts, fallback:true});
  }
  if(p==='/api/orderbook'){ const id=q.get('coin')||'bitcoin'; const price=priceOf(id)||100; const bids=[], asks=[];
    for(let i=1;i<=15;i++){ const bp=price*(1-i*0.0008), ap=price*(1+i*0.0008); bids.push({price:bp, qty:+(Math.random()*2+0.1).toFixed(4)}); asks.push({price:ap, qty:+(Math.random()*2+0.1).toFixed(4)}); }
    if(me){ for(const o of db.orders.filter(x=>x.userId===me.id&&x.coinId===id&&x.status==='open')){ const e={price:o.price||price, qty:o.side==='buy'? (o.amountUsd/(o.price||price)):(o.amountCoin||0), you:true}; (o.side==='buy'?bids:asks).unshift(e); } }
    const trades=db.trades.filter(t=>t.coinId===id).slice(0,20);
    return send(res,200,{coinId:id, price, spread:+(asks[0].price-bids[0].price).toFixed(4), bids, asks, recentTrades:trades, note:'2s polling, Nexus market-maker depth — no WebSocket'}); }
  if(p==='/api/refresh'){ await fetchMarkets(); evaluateOrders(); return send(res,200,{ok:true, updatedAt:Date.now()}); }

  // ---- portfolio / spot ----
  if(p==='/api/portfolio'){ const u=need(); if(!u) return; const h=holdingsOf(u.id); const items=Object.entries(h).filter(([,a])=>a>0.0000001).map(([cid,amt])=>({coinId:cid,...coinMeta(cid), amount:amt, price:priceOf(cid), value:amt*priceOf(cid)})); const total=items.reduce((s,i)=>s+i.value,0)+u.cash; return send(res,200,{cash:u.cash, holdings:items, totalValue:total, trades:db.trades.filter(t=>t.userId===u.id).slice(0,50), watchlist:db.watchlist[u.id]||[]}); }
  if(p==='/api/trade'&&req.method==='POST'){ const u=need(); if(!u) return; const {coinId, side, amountUsd}=body; const price=priceOf(coinId); if(!price) return send(res,400,{error:'Unknown coin'});
    const o={id:nid('ord'), userId:u.id, coinId, side, type:'market', amountUsd:+amountUsd, status:'filled', createdAt:now()};
    const qty=amountUsd/price; if(!executeFill(u,o,amountUsd,qty,price,'market')) return send(res,400,{error:'Insufficient funds / holdings'}); db.orders.unshift(o); saveDB(); return send(res,200,{ok:true, order:o, cash:u.cash}); }
  if(p==='/api/orders'&&req.method==='POST'){ const u=need(); if(!u) return; const {coinId, side, type, price, amountUsd, amountCoin, trigger, trailPct, slices}=body;
    const o={id:nid('ord'), userId:u.id, coinId, side, type:type||'limit', price:+price||priceOf(coinId), trigger:+trigger||0, trailPct:+trailPct||2, amountUsd:+amountUsd||0, amountCoin:+amountCoin||0, slices:+slices||3, slicesDone:0, best:priceOf(coinId), status:'open', createdAt:now()};
    if(body.ocoGroup) o.ocoGroup=body.ocoGroup;
    // OCO: create paired leg
    if(type==='oco' && body.ocoPrice){ const leg={...o, id:nid('ord'), type:'limit', price:+body.ocoPrice, side: side==='buy'?'sell':'buy', ocoGroup:o.id}; o.ocoGroup=o.id; db.orders.unshift(leg); }
    db.orders.unshift(o); saveDB(); evaluateOrders(); return send(res,200,{ok:true, order:o}); }
  if(p==='/api/orders'&&req.method==='GET'){ const u=need(); if(!u) return; return send(res,200,{orders:db.orders.filter(o=>o.userId===u.id).slice(0,100)}); }
  if(p==='/api/orders/cancel'&&req.method==='POST'){ const u=need(); if(!u) return; const o=db.orders.find(x=>x.id===body.orderId&&x.userId===u.id); if(!o) return send(res,404,{error:'Order not found'}); o.status='cancelled'; saveDB(); return send(res,200,{ok:true}); }
  if(p==='/api/watchlist'&&req.method==='POST'){ const u=need(); if(!u) return; const w=db.watchlist[u.id]||[]; const i=w.indexOf(body.coinId); if(i>=0) w.splice(i,1); else w.push(body.coinId); db.watchlist[u.id]=w; saveDB(); return send(res,200,{watchlist:w}); }
  if(p==='/api/resetPortfolio'&&req.method==='POST'){ const u=need(); if(!u) return; u.cash=100000; db.holdings[u.id]={}; db.trades=db.trades.filter(t=>t.userId!==u.id); db.orders=db.orders.filter(o=>o.userId!==u.id); saveDB(); return send(res,200,{ok:true, cash:100000}); }

  // ---- margin ----
  if(p==='/api/margin'){ const u=need(); if(!u) return; const loans=db.marginLoans.filter(l=>l.userId===u.id&&l.status==='open'); const borrowed=loans.reduce((s,l)=>s+l.principal,0); const h=holdingsOf(u.id); const assets=u.cash+Object.entries(h).reduce((s,[c,a])=>s+a*priceOf(c),0); const level=borrowed? assets/borrowed : 99; return send(res,200,{loans, borrowed, assets, marginLevel:+level.toFixed(2), canBorrow: level>=1.5}); }
  if(p==='/api/margin/borrow'&&req.method==='POST'){ const u=need(); if(!u) return; const {coinId, amountUsd, leverage}=body; const lev=Math.min(10,Math.max(2,+leverage||3)); const borrowed=amountUsd*(lev-1)/lev; const h=holdingsOf(u.id); const assets=u.cash+Object.entries(h).reduce((s,[c,a])=>s+a*priceOf(c),0); const existing=db.marginLoans.filter(l=>l.userId===u.id&&l.status==='open').reduce((s,l)=>s+l.principal,0); if(existing+borrowed>0 && (assets/(existing+borrowed))<1.5) return send(res,400,{error:'Borrowing blocked: margin level would fall below 1.50'});
    const price=priceOf(coinId); const qty=amountUsd/price; u.cash+=0; h[coinId]=(h[coinId]||0)+qty; const loan={id:nid('ml'), userId:u.id, coinId, principal:borrowed, leverage:lev, amountUsd, createdAt:now(), status:'open'}; db.marginLoans.unshift(loan); db.trades.unshift({id:nid('tr'), userId:u.id, coinId, symbol:coinMeta(coinId).symbol, side:'buy', type:'margin', qty, price, amountUsd, fee:feeFor(amountUsd), createdAt:now(), note:lev+'x margin'}); saveDB(); return send(res,200,{ok:true, loan}); }
  if(p==='/api/margin/repay'&&req.method==='POST'){ const u=need(); if(!u) return; const l=db.marginLoans.find(x=>x.id===body.loanId&&x.userId===u.id); if(!l) return send(res,404,{error:'Loan not found'}); const days=(Date.now()-new Date(l.createdAt).getTime())/86400000; const interest=l.principal*0.0002*Math.max(0,days); const total=l.principal+interest; const pay=Math.min(total, +body.amount||total); if(u.cash<pay) return send(res,400,{error:'Insufficient cash'}); u.cash-=pay; l.principal=Math.max(0, l.principal-(pay-interest>0?pay-interest:0)); if(l.principal<=0.01) l.status='repaid'; saveDB(); return send(res,200,{ok:true, loan:l, interestPaid:+interest.toFixed(4)}); }

  // ---- futures ----
  if(p==='/api/futures'){ const u=need(); if(!u) return; return send(res,200,{positions:db.futures.filter(f=>f.userId===u.id).slice(0,50)}); }
  if(p==='/api/futures/open'&&req.method==='POST'){ const u=need(); if(!u) return; const {coinId, side, leverage, margin}=body; const price=priceOf(coinId); const lev=Math.min(50,Math.max(1,+leverage||10)); if(u.cash<+margin) return send(res,400,{error:'Insufficient cash'}); u.cash-=+margin; const qty=(+margin*lev)/price; const liq= side==='long'? price*(1-0.9/lev) : price*(1+0.9/lev); const f={id:nid('fut'), userId:u.id, coinId, side, leverage:lev, margin:+margin, qty, entryPrice:price, liquidationPrice:+liq.toFixed(4), status:'open', createdAt:now()}; db.futures.unshift(f);
    // copy mirror futures
    for(const fl of db.copyFollows.filter(x=>x.leadId===u.id)){ const fu=db.users.find(x=>x.id===fl.followerId); if(!fu||fu.cash< +margin*(fl.percent||50)/100) continue; const m=+margin*(fl.percent||50)/100; fu.cash-=m; db.futures.unshift({...f, id:nid('fut'), userId:fu.id, margin:m, qty:(m*lev)/price}); }
    saveDB(); return send(res,200,{ok:true, position:f}); }
  if(p==='/api/futures/close'&&req.method==='POST'){ const u=need(); if(!u) return; const f=db.futures.find(x=>x.id===body.positionId&&x.userId===u.id&&x.status==='open'); if(!f) return send(res,404,{error:'Position not found'}); const p=priceOf(f.coinId); const pnl=(f.side==='long'? p-f.entryPrice : f.entryPrice-p)*f.qty; f.status='closed'; f.exitPrice=p; f.pnl=+pnl.toFixed(2); u.cash+=f.margin+pnl; saveDB(); return send(res,200,{ok:true, position:f, pnl:f.pnl}); }

  // ---- options (Black-Scholes) ----
  if(p==='/api/options'){ const u=need(); if(!u) return; const coinId=q.get('coin')||'bitcoin'; const S=priceOf(coinId); const strikes=[0.9,0.95,1,1.05,1.1].map(m=>+(S*m).toFixed(2)); const list=[]; for(const d of [1,7,30]) for(const k of strikes) for(const type of ['call','put']) list.push({coinId, type, strike:k, expiryDays:d, price:+bsPrice(S,k,d/365,0.02,0.8,type).toFixed(2)}); return send(res,200,{options:list, positions:db.options.filter(o=>o.userId===u.id).slice(0,50), underlying:S}); }
  if(p==='/api/options/buy'&&req.method==='POST'){ const u=need(); if(!u) return; const {coinId,type,strike,expiryDays,qty}=body; const S=priceOf(coinId); const prem=bsPrice(S,+strike,+expiryDays/365,0.02,0.8,type); const cost=prem*(+qty||1); if(u.cash<cost) return send(res,400,{error:'Insufficient cash'}); u.cash-=cost; const o={id:nid('opt'), userId:u.id, coinId, type, strike:+strike, expiryDays:+expiryDays, qty:+qty||1, premium:+prem.toFixed(2), cost:+cost.toFixed(2), status:'open', createdAt:now(), expiresAt:new Date(Date.now()+expiryDays*86400000).toISOString()}; db.options.unshift(o); saveDB(); return send(res,200,{ok:true, position:o}); }
  if(p==='/api/options/close'&&req.method==='POST'){ const u=need(); if(!u) return; const o=db.options.find(x=>x.id===body.positionId&&x.userId===u.id&&x.status==='open'); if(!o) return send(res,404,{error:'Position not found'}); const S=priceOf(o.coinId); const daysLeft=Math.max(0,(new Date(o.expiresAt)-Date.now())/86400000); const val=bsPrice(S,o.strike,daysLeft/365,0.02,0.8,o.type)*o.qty; const intrinsic=Math.max(0, o.type==='call'? S-o.strike : o.strike-S)*o.qty; const settle=daysLeft<=0? intrinsic : val; o.status='closed'; o.settlement=+settle.toFixed(2); u.cash+=settle; saveDB(); return send(res,200,{ok:true, position:o, settlement:o.settlement}); }

  const handled = await extraRoutes(req,res,url,p,body,me,need);
  if(handled) return;
  const handled2 = await extraRoutes2(req,res,url,p,body,me,need);
  if(handled2) return;
  return send(res,404,{error:'API route not found: '+p});
}

// ---- second half of handleApi: split via wrapper ----
// NOTE: the routes below are registered by patching handleApi: we re-define
// handleApi2 and call it from handleApi's fallthrough. To keep this file
// simple, handleApi2 is invoked before the 404 above in the real flow via
// the `extraRoutes` check inserted below.
async function extraRoutes(req,res,url,p,body,me,need){
  const q=url.searchParams;
  // ---- wallet ----
  if(p==='/api/wallet'){ const u=need(); if(!u) return true; const h=holdingsOf(u.id); const items=Object.entries(h).filter(([,a])=>a>0).map(([cid,amt])=>({coinId:cid,...coinMeta(cid), amount:amt, value:amt*priceOf(cid)})); return send(res,200,{cash:u.cash, balances:items, history:db.walletTx.filter(t=>t.userId===u.id).slice(0,100), kycLevel:u.kycLevel}), true; }
  if(p==='/api/wallet/depositAddress'){ const u=need(); if(!u) return true; const {coinId, network}=body; const sym=coinMeta(coinId).symbol; const addr='0x'+crypto.createHash('sha256').update(u.id+coinId+(network||'')).digest('hex').slice(0,40); return send(res,200,{coinId, network:network||'Ethereum', address:addr, destinationTag: sym==='XRP'? String(100000+ (parseInt(u.id.slice(0,4),16)%899999)) : null, note:'Simulated deposit address — paper only'}), true; }
  if(p==='/api/wallet/deposit'&&req.method==='POST'){ const u=need(); if(!u) return true; const {coinId, amountUsd}=body; const price=priceOf(coinId); const qty=+amountUsd/price; const h=holdingsOf(u.id); h[coinId]=(h[coinId]||0)+qty; const tx={id:nid('tx'), userId:u.id, type:'deposit', coinId, amount:qty, amountUsd:+amountUsd, txid:'0x'+crypto.randomBytes(16).toString('hex'), status:'confirmed', createdAt:now()}; db.walletTx.unshift(tx); saveDB(); return send(res,200,{ok:true, tx, note:'Simulated deposit — credited at live price'}), true; }
  if(p==='/api/wallet/withdraw'&&req.method==='POST'){ const u=need(); if(!u) return true; const {coinId, amount, address}=body; const fees={Bitcoin:0.0005,Ethereum:0.005,Solana:0.01}; const fee=fees[body.network]||0.01; if(+amount<10) return send(res,400,{error:'Minimum withdrawal is $10'}), true; const limit=KYC_LIMITS[u.kycLevel]||KYC_LIMITS.none; const today=db.walletTx.filter(t=>t.userId===u.id&&t.type==='withdraw'&&t.createdAt.slice(0,10)===now().slice(0,10)).reduce((s,t)=>s+(t.amountUsd||0),0); if(today+(+amount)>limit.daily) return send(res,400,{error:'Daily withdrawal limit for '+u.kycLevel+' is $'+limit.daily}), true;
    if(u.twoFa?.enabled && !verifyTotp(u.twoFa.secret, body.totpCode||'')) return send(res,400,{error:'2FA code required for withdrawal'}), true;
    if(u.whitelistOnly && !(u.whitelist||[]).includes(address)) return send(res,400,{error:'Address not whitelisted (whitelist-only mode)'}), true;
    const h=holdingsOf(u.id); const price=priceOf(coinId); const qty=+amount/price; if((h[coinId]||0)<qty) return send(res,400,{error:'Insufficient balance'}), true; h[coinId]-=qty; const tx={id:nid('tx'), userId:u.id, type:'withdraw', coinId, amount:qty, amountUsd:+amount, fee, txid:'0x'+crypto.randomBytes(16).toString('hex'), status:'confirmed', createdAt:now()}; db.walletTx.unshift(tx); saveDB(); return send(res,200,{ok:true, tx}), true; }
  // ---- earn ----
  if(p==='/api/earn'){ const u=need(); if(!u) return true; const products=[{coinId:'tether',term:'Flexible',apy:4},{coinId:'tether',term:'30-day',apy:7},{coinId:'tether',term:'90-day',apy:10},{coinId:'bitcoin',term:'Flexible',apy:2},{coinId:'ethereum',term:'30-day',apy:5}]; return send(res,200,{products, stakes:db.stakes.filter(s=>s.userId===u.id)}), true; }
  if(p==='/api/earn/stake'&&req.method==='POST'){ const u=need(); if(!u) return true; const {coinId, amount, term, apy}=body; const h=holdingsOf(u.id); if((h[coinId]||0)<+amount && coinId!=='tether') { /* allow cash stake for USDT */ }
    let qty=+amount; if(coinId==='tether'){ if(u.cash<qty) return send(res,400,{error:'Insufficient cash'}), true; u.cash-=qty; } else { if((h[coinId]||0)<qty) return send(res,400,{error:'Insufficient balance'}), true; h[coinId]-=qty; }
    const s={id:nid('stk'), userId:u.id, coinId, amount:qty, term:term||'Flexible', apy:+apy||4, createdAt:now(), status:'active'}; db.stakes.unshift(s); saveDB(); return send(res,200,{ok:true, stake:s}), true; }
  if(p==='/api/earn/redeem'&&req.method==='POST'){ const u=need(); if(!u) return true; const s=db.stakes.find(x=>x.id===body.stakeId&&x.userId===u.id&&x.status==='active'); if(!s) return send(res,404,{error:'Stake not found'}), true; const days=(Date.now()-new Date(s.createdAt).getTime())/86400000; const reward=s.amount*(s.apy/100)*(days/365); s.status='redeemed'; s.reward=+reward.toFixed(6); if(s.coinId==='tether') u.cash+=s.amount+reward; else { const h=holdingsOf(u.id); h[s.coinId]=(h[s.coinId]||0)+s.amount+reward; } saveDB(); return send(res,200,{ok:true, stake:s, reward:s.reward}), true; }
  // ---- P2P ----
  if(p==='/api/p2p'){ const u=need(); if(!u) return true; return send(res,200,{ads:db.p2pAds.filter(a=>a.status==='active').slice(0,100), myAds:db.p2pAds.filter(a=>a.userId===u.id), orders:db.p2pOrders.filter(o=>o.buyerId===u.id||o.sellerId===u.id).slice(0,50), fiats:Object.keys(FIAT)}), true; }
  if(p==='/api/p2p/ad'&&req.method==='POST'){ const u=need(); if(!u) return true; const a={id:nid('p2p'), userId:u.id, ...body, status:'active', createdAt:now()}; db.p2pAds.unshift(a); saveDB(); return send(res,200,{ok:true, ad:a}), true; }
  if(p==='/api/p2p/order'&&req.method==='POST'){ const u=need(); if(!u) return true; const ad=db.p2pAds.find(x=>x.id===body.adId); if(!ad) return send(res,404,{error:'Ad not found'}), true; const o={id:nid('p2po'), adId:ad.id, buyerId: ad.type==='sell'? u.id: ad.userId, sellerId: ad.type==='sell'? ad.userId: u.id, coinId:ad.coinId, amount:+body.amount, fiat:ad.fiat, price:ad.price, status:'created', createdAt:now()}; db.p2pOrders.unshift(o); saveDB(); return send(res,200,{ok:true, order:o}), true; }
  if(p==='/api/p2p/action'&&req.method==='POST'){ const u=need(); if(!u) return true; const o=db.p2pOrders.find(x=>x.id===body.orderId); if(!o) return send(res,404,{error:'Order not found'}), true; const map={'mark-paid':'paid','release':'released','cancel':'cancelled'}; o.status=map[body.action]||o.status; if(body.action==='release'){ const h=holdingsOf(o.sellerId); const qty=o.amount/priceOf(o.coinId); h[o.coinId]=Math.max(0,(h[o.coinId]||0)-qty); const hb=holdingsOf(o.buyerId); hb[o.coinId]=(hb[o.coinId]||0)+qty; } saveDB(); return send(res,200,{ok:true, order:o}), true; }
  if(p==='/api/p2p/ad/status'&&req.method==='POST'){ const u=need(); if(!u) return true; const a=db.p2pAds.find(x=>x.id===body.adId&&x.userId===u.id); if(!a) return send(res,404,{error:'Ad not found'}), true; a.status=body.status; saveDB(); return send(res,200,{ok:true}), true; }
  // ---- KYC ----
  if(p==='/api/kyc'&&req.method==='POST'){ const u=need(); if(!u) return true; const {level, country, documentType}=body; let status='Pending', risk=20; if(SANCTIONED.includes(country)){ status='Rejected'; risk=95; } else if(level==='Basic' && country && !SANCTIONED.includes(country)){ status='Verified'; risk=10; u.kycLevel='Basic'; u.kycStatus='Verified'; }
    const app={id:nid('kyc'), userId:u.id, level, country, documentType, status, riskScore:risk, createdAt:now()}; db.kycApps.unshift(app); if(status!=='Verified'){ u.kycStatus='Pending'; } saveDB(); return send(res,200,{ok:true, application:app, note:'Automated screening: sanctioned jurisdictions auto-rejected, clean low-risk Basic auto-verified'}), true; }
  if(p==='/api/kyc/me'){ const u=need(); if(!u) return true; return send(res,200,{level:u.kycLevel, status:u.kycStatus, limits:KYC_LIMITS[u.kycLevel]||KYC_LIMITS.none, applications:db.kycApps.filter(a=>a.userId===u.id)}), true; }
  if(p==='/api/kyc/list'){ const u=need(); if(!u) return true; if(!requireRole(u,res,['Admin'])) return true; return send(res,200,{applications:db.kycApps}), true; }
  if(p==='/api/kyc/review'&&req.method==='POST'){ const u=need(); if(!u) return true; if(!requireRole(u,res,['Admin'])) return true; const a=db.kycApps.find(x=>x.id===body.applicationId); if(!a) return send(res,404,{error:'Not found'}), true; a.status=body.decision==='verify'?'Verified':'Rejected'; a.reason=body.reason||''; const ap=db.users.find(x=>x.id===a.userId); if(ap){ ap.kycStatus=a.status; if(a.status==='Verified') ap.kycLevel=a.level; } notify(a.userId,'KYC '+a.status,'Your '+a.level+' KYC was '+a.status.toLowerCase(), a.status==='Verified'?'success':'error'); saveDB(); return send(res,200,{ok:true}), true; }
  // ---- referrals ----
  if(p==='/api/referral'){ const u=need(); if(!u) return true; const friends=db.users.filter(x=>x.referredBy===u.referralCode); const tier=friends.length>=50?'Gold':friends.length>=25?'Silver':friends.length>=10?'Bronze':'Starter'; const cap={Starter:0.20,Bronze:0.30,Silver:0.40,Gold:0.50}[tier]; return send(res,200,{code:u.referralCode, tier, cap, rate:u.commissionRate||0.20, friends:friends.map(f=>({email:maskEmail(f.email), earned:0})), totalCommission:u.affiliateEarned||0, commissions:db.commissions.filter(c=>c.referrerId===u.id), payouts:db.payouts.filter(x=>x.userId===u.id)}), true; }
  if(p==='/api/referral/rate'&&req.method==='POST'){ const u=need(); if(!u) return true; const friends=db.users.filter(x=>x.referredBy===u.referralCode).length; const cap=friends>=50?0.50:friends>=25?0.40:friends>=10?0.30:0.20; if(+body.rate>cap) return send(res,400,{error:'Rate capped at '+(cap*100)+'% for your tier'}), true; u.commissionRate=+body.rate; saveDB(); return send(res,200,{ok:true, rate:u.commissionRate}), true; }
  if(p==='/api/referral/payout'&&req.method==='POST'){ const u=need(); if(!u) return true; if((u.affiliateEarned||0)<10) return send(res,400,{error:'Minimum payout is $10'}), true; const amt=u.affiliateEarned; u.affiliateEarned=0; u.cash+=amt; db.payouts.unshift({id:nid('pay'), userId:u.id, amount:amt, createdAt:now()}); saveDB(); return send(res,200,{ok:true, amount:amt}), true; }
  // ---- Coin Lab ----
  if(p==='/api/lab'&&req.method==='GET'){ const u=need(); if(!u) return true; return send(res,200,{coins:db.labCoins}), true; }
  if(p==='/api/lab/create'&&req.method==='POST'){ const u=need(); if(!u) return true; if(!requireRole(u,res,['Admin'])) return true; const {name,symbol,blockchain,totalSupply,launchFloat,initialPrice,volatility,kind}=body; if(db.labCoins.find(c=>c.symbol===(symbol||'').toUpperCase())||SEEDED.find(s=>s[1]===(symbol||'').toUpperCase())) return send(res,400,{error:'Symbol already exists'}), true;
    const isMeme=kind==='meme'; const c={id:'lab-'+(symbol||'X').toLowerCase(), name, symbol:(symbol||'').toUpperCase(), blockchain:blockchain||'Solana', totalSupply: isMeme?1e9:(+totalSupply||1e8), circulatingSupply: isMeme?1e9: (+totalSupply||1e8)*(+launchFloat||20)/100, price: isMeme?0.000001:(+initialPrice||0.1), volatility: volatility==='Degen'?0.05:(+volatility||0.01), kind: isMeme?'meme':'standard', status: body.status||'live', change24h:0, createdAt:now(), lastDrift:now()}; db.labCoins.unshift(c); priceMap[c.id]=c.price; saveDB(); return send(res,200,{ok:true, coin:c}), true; }
  if(p==='/api/lab/status'&&req.method==='POST'){ const u=need(); if(!u) return true; if(!requireRole(u,res,['Admin'])) return true; const c=db.labCoins.find(x=>x.id===body.coinId); if(!c) return send(res,404,{error:'Not found'}), true; c.status=body.status; saveDB(); return send(res,200,{ok:true}), true; }
  // ---- Copy & Bots ----
  if(p==='/api/copy'){ const u=need(); if(!u) return true; return send(res,200,{leads:db.copyLeads, follows:db.copyFollows.filter(f=>f.followerId===u.id), myLead:db.copyLeads.find(l=>l.userId===u.id)||null}), true; }
  if(p==='/api/copy/lead'&&req.method==='POST'){ const u=need(); if(!u) return true; const l={userId:u.id, ...body, trades:db.trades.filter(t=>t.userId===u.id).length, createdAt:now()}; db.copyLeads=db.copyLeads.filter(x=>x.userId!==u.id); db.copyLeads.unshift(l); saveDB(); return send(res,200,{ok:true, lead:l}), true; }
  if(p==='/api/copy/follow'&&req.method==='POST'){ const u=need(); if(!u) return true; db.copyFollows=db.copyFollows.filter(f=>!(f.followerId===u.id&&f.leadId===body.leadId)); db.copyFollows.unshift({id:nid('cf'), followerId:u.id, leadId:body.leadId, percent:+body.percent||50, createdAt:now()}); saveDB(); return send(res,200,{ok:true}), true; }
  if(p==='/api/copy/unfollow'&&req.method==='POST'){ const u=need(); if(!u) return true; db.copyFollows=db.copyFollows.filter(f=>!(f.followerId===u.id&&f.leadId===body.leadId)); saveDB(); return send(res,200,{ok:true}), true; }
  if(p==='/api/bots'){ const u=need(); if(!u) return true; return send(res,200,{bots:db.bots.filter(b=>b.userId===u.id)}), true; }
  if(p==='/api/bots/create'&&req.method==='POST'){ const u=need(); if(!u) return true; const b={id:nid('bot'), userId:u.id, ...body, status:'active', createdAt:now()}; db.bots.unshift(b);
    if(b.type==='DCA'){ const price=priceOf(b.coinId); const amt=+b.amountPerBuy||100; if(u.cash>=amt){ u.cash-=amt; const h=holdingsOf(u.id); h[b.coinId]=(h[b.coinId]||0)+amt/price; db.trades.unshift({id:nid('tr'), userId:u.id, coinId:b.coinId, symbol:coinMeta(b.coinId).symbol, side:'buy', type:'bot-dca', qty:amt/price, price, amountUsd:amt, fee:feeFor(amt), createdAt:now(), note:'DCA first buy'}); } }
    saveDB(); return send(res,200,{ok:true, bot:b}), true; }
  if(p==='/api/bots/status'&&req.method==='POST'){ const u=need(); if(!u) return true; const b=db.bots.find(x=>x.id===body.botId&&x.userId===u.id); if(!b) return send(res,404,{error:'Not found'}), true; b.status=body.status; saveDB(); return send(res,200,{ok:true}), true; }
  if(p==='/api/bots/delete'&&req.method==='POST'){ const u=need(); if(!u) return true; db.bots=db.bots.filter(x=>!(x.id===body.botId&&x.userId===u.id)); saveDB(); return send(res,200,{ok:true}), true; }
  // ---- fiat ramp ----
  if(p==='/api/fiat'){ const u=need(); if(!u) return true; return send(res,200,{fiats:Object.keys(FIAT), rates:FIAT, history:db.fiatTx.filter(t=>t.userId===u.id).slice(0,50)}), true; }
  if(p==='/api/fiat/buy'&&req.method==='POST'){ const u=need(); if(!u) return true; const {fiat, amount, coinId, method}=body; const feeRate=method==='card'?0.0249:0.008; const fee=+amount*feeRate; const usd=(+amount-fee)/(FIAT[fiat]||1); const price=priceOf(coinId); const qty=usd/price; const h=holdingsOf(u.id); h[coinId]=(h[coinId]||0)+qty; db.fiatTx.unshift({id:nid('ft'), userId:u.id, type:'buy', fiat, amount:+amount, coinId, qty, fee:+fee.toFixed(2), createdAt:now()}); saveDB(); return send(res,200,{ok:true, qty, fee:+fee.toFixed(2), note:'Simulated fiat purchase — paper only'}), true; }
  if(p==='/api/fiat/sell'&&req.method==='POST'){ const u=need(); if(!u) return true; const {fiat, coinId, amountCoin, method}=body; const price=priceOf(coinId); const usd=+amountCoin*price; const fee=usd*(method==='card'?0.0249:0.008); const h=holdingsOf(u.id); if((h[coinId]||0)<+amountCoin) return send(res,400,{error:'Insufficient balance'}), true; h[coinId]-=+amountCoin; u.cash+=usd-fee; db.fiatTx.unshift({id:nid('ft'), userId:u.id, type:'sell', fiat, amount:+(usd-fee).toFixed(2), coinId, qty:+amountCoin, fee:+fee.toFixed(2), createdAt:now()}); saveDB(); return send(res,200,{ok:true, received:+(usd-fee).toFixed(2)}), true; }
  return false;
}

async function extraRoutes2(req,res,url,p,body,me,need){
  const q=url.searchParams;
  // ---- alerts & notifications ----
  if(p==='/api/alerts'&&req.method==='GET'){ const u=need(); if(!u) return true; return send(res,200,{alerts:db.alerts.filter(a=>a.userId===u.id)}), true; }
  if(p==='/api/alerts'&&req.method==='POST'){ const u=need(); if(!u) return true; const a={id:nid('al'), userId:u.id, coinId:body.coinId, condition:body.condition||'above', price:+body.price, fired:false, createdAt:now()}; db.alerts.unshift(a); saveDB(); return send(res,200,{ok:true, alert:a}), true; }
  if(p==='/api/alerts/delete'&&req.method==='POST'){ const u=need(); if(!u) return true; db.alerts=db.alerts.filter(a=>!(a.id===body.alertId&&a.userId===u.id)); saveDB(); return send(res,200,{ok:true}), true; }
  if(p==='/api/notifications'){ const u=need(); if(!u) return true; return send(res,200,{notifications:db.notifications.filter(n=>n.userId===u.id).slice(0,100), unread:db.notifications.filter(n=>n.userId===u.id&&!n.read).length}), true; }
  if(p==='/api/notifications/read'&&req.method==='POST'){ const u=need(); if(!u) return true; db.notifications.forEach(n=>{ if(n.userId===u.id) n.read=true; }); saveDB(); return send(res,200,{ok:true}), true; }
  // ---- tax & export ----
  if(p==='/api/tax'){ const u=need(); if(!u) return true; const year=+(q.get('year')||new Date().getFullYear()); const trades=db.trades.filter(t=>t.userId===u.id&&new Date(t.createdAt).getFullYear()===year);
    // FIFO simplified: sells realise gain vs average buy price per coin
    const buys={}; let proceeds=0, cost=0; for(const t of [...trades].reverse()){ if(t.side==='buy'){ buys[t.coinId]=buys[t.coinId]||{qty:0,cost:0}; buys[t.coinId].qty+=t.qty; buys[t.coinId].cost+=t.amountUsd; } else { const b=buys[t.coinId]||{qty:0,cost:0}; const avg=b.qty? b.cost/b.qty : t.price; proceeds+=t.amountUsd; cost+=avg*t.qty; } }
    return send(res,200,{year, trades:trades.length, proceeds:+proceeds.toFixed(2), costBasis:+cost.toFixed(2), gain:+(proceeds-cost).toFixed(2), disposals:trades.filter(t=>t.side==='sell')}), true; }
  if(p==='/api/export'){ const u=need(); if(!u) return true; const kind=q.get('kind')||'trades'; let rows=[], head='';
    const csv=(h,rs)=> h+'\n'+rs.map(r=>r.map(v=>`"${String(v??'').replace(/"/g,'""')}"`).join(',')).join('\n');
    if(kind==='trades'){ head='id,coin,side,type,qty,price,amountUsd,fee,date'; rows=db.trades.filter(t=>t.userId===u.id).map(t=>[t.id,t.symbol,t.side,t.type,t.qty,t.price,t.amountUsd,t.fee,t.createdAt]); }
    else if(kind==='wallet'){ head='id,type,coin,amount,amountUsd,txid,date'; rows=db.walletTx.filter(t=>t.userId===u.id).map(t=>[t.id,t.type,t.coinId,t.amount,t.amountUsd,t.txid,t.createdAt]); }
    else if(kind==='fiat'){ head='id,type,fiat,amount,coin,qty,fee,date'; rows=db.fiatTx.filter(t=>t.userId===u.id).map(t=>[t.id,t.type,t.fiat,t.amount,t.coinId,t.qty,t.fee,t.createdAt]); }
    else if(kind==='futures'){ head='id,coin,side,leverage,margin,entry,exit,pnl,status,date'; rows=db.futures.filter(t=>t.userId===u.id).map(t=>[t.id,t.coinId,t.side,t.leverage,t.margin,t.entryPrice,t.exitPrice||'',t.pnl||'',t.status,t.createdAt]); }
    else if(kind==='staking'){ head='id,coin,amount,term,apy,reward,status,date'; rows=db.stakes.filter(t=>t.userId===u.id).map(t=>[t.id,t.coinId,t.amount,t.term,t.apy,t.reward||'',t.status,t.createdAt]); }
    else if(kind==='commissions'){ head='id,friend,amount,volume,date'; rows=db.commissions.filter(t=>t.referrerId===u.id).map(t=>[t.id,t.friendEmail,t.amount,t.volume,t.createdAt]); }
    else { head='id,coin,side,qty,price,amountUsd,date'; rows=db.trades.filter(t=>t.userId===u.id&&t.side==='sell').map(t=>[t.id,t.symbol,t.side,t.qty,t.price,t.amountUsd,t.createdAt]); }
    res.writeHead(200,{'Content-Type':'text/csv','Content-Disposition':`attachment; filename="${kind}.csv"`}); res.end(csv(head,rows)); return true; }
  // ---- launchpad & NFT ----
  if(p==='/api/launchpad'){ const u=need(); if(!u) return true; return send(res,200,{projects:db.launchpad, subscriptions:db.launchpadSubs.filter(s=>s.userId===u.id)}), true; }
  if(p==='/api/launchpad/create'&&req.method==='POST'){ const u=need(); if(!u) return true; if(!requireRole(u,res,['Admin'])) return true; const pr={id:nid('lp'), ...body, status:'upcoming', raised:0, createdAt:now()}; db.launchpad.unshift(pr); saveDB(); return send(res,200,{ok:true, project:pr}), true; }
  if(p==='/api/launchpad/subscribe'&&req.method==='POST'){ const u=need(); if(!u) return true; const pr=db.launchpad.find(x=>x.id===body.projectId); if(!pr) return send(res,404,{error:'Project not found'}), true; if(u.cash<+body.amountUsd) return send(res,400,{error:'Insufficient cash'}), true; u.cash-=+body.amountUsd; pr.raised=(pr.raised||0)+ +body.amountUsd; const tokens=+body.amountUsd/(+pr.price||0.1); const h=holdingsOf(u.id); const cid='launch-'+pr.id; h[cid]=(h[cid]||0)+tokens; priceMap[cid]=+pr.price||0.1; db.launchpadSubs.unshift({id:nid('lps'), userId:u.id, projectId:pr.id, amountUsd:+body.amountUsd, tokens, createdAt:now()}); saveDB(); return send(res,200,{ok:true, tokens}), true; }
  if(p==='/api/launchpad/status'&&req.method==='POST'){ const u=need(); if(!u) return true; if(!requireRole(u,res,['Admin'])) return true; const pr=db.launchpad.find(x=>x.id===body.projectId); if(!pr) return send(res,404,{error:'Not found'}), true; pr.status=body.status; saveDB(); return send(res,200,{ok:true}), true; }
  if(p==='/api/nfts'){ const u=need(); if(!u) return true; return send(res,200,{nfts:db.nfts}), true; }
  if(p==='/api/nfts/mint'&&req.method==='POST'){ const u=need(); if(!u) return true; const n={id:nid('nft'), ownerId:u.id, name:body.name||'Nexus Art #'+(db.nfts.length+1), image:body.image||'', price:null, listed:false, createdAt:now()}; db.nfts.unshift(n); saveDB(); return send(res,200,{ok:true, nft:n}), true; }
  if(p==='/api/nfts/list'&&req.method==='POST'){ const u=need(); if(!u) return true; const n=db.nfts.find(x=>x.id===body.nftId&&x.ownerId===u.id); if(!n) return send(res,404,{error:'Not found'}), true; n.price=+body.price; n.listed=true; saveDB(); return send(res,200,{ok:true}), true; }
  if(p==='/api/nfts/buy'&&req.method==='POST'){ const u=need(); if(!u) return true; const n=db.nfts.find(x=>x.id===body.nftId&&x.listed); if(!n) return send(res,404,{error:'Not listed'}), true; if(n.ownerId===u.id) return send(res,400,{error:'You already own this NFT'}), true; const fee=n.price*0.025; if(u.cash<n.price) return send(res,400,{error:'Insufficient cash'}), true; u.cash-=n.price; const seller=db.users.find(x=>x.id===n.ownerId); if(seller) seller.cash+=n.price-fee; n.ownerId=u.id; n.listed=false; saveDB(); return send(res,200,{ok:true, fee:+fee.toFixed(2)}), true; }
  // ---- security: 2FA, anti-phishing, whitelist, devices, passkeys, API keys ----
  if(p==='/api/security'){ const u=need(); if(!u) return true; return send(res,200,{twoFaEnabled:!!u.twoFa?.enabled, antiPhishing:u.antiPhishing||'', whitelist:u.whitelist||[], whitelistOnly:!!u.whitelistOnly, devices:db.devices.filter(d=>d.userId===u.id), passkeys:db.passkeys.filter(k=>k.userId===u.id).map(k=>({id:k.id, name:k.name, createdAt:k.createdAt})), apiKeys:db.apiKeys.filter(k=>k.userId===u.id).map(k=>({id:k.id, label:k.label, scope:k.scope, createdAt:k.createdAt, lastUsed:k.lastUsed||null}))}), true; }
  if(p==='/api/security/2fa/start'&&req.method==='POST'){ const u=need(); if(!u) return true; const secret=b32encode(crypto.randomBytes(10)); u.twoFa={enabled:false, secret, recoveryCodes:[]}; saveDB(); return send(res,200,{secret, otpauth:`otpauth://totp/Nexus:${encodeURIComponent(u.email)}?secret=${secret}&issuer=Nexus`}), true; }
  if(p==='/api/security/2fa/confirm'&&req.method==='POST'){ const u=need(); if(!u) return true; if(!u.twoFa?.secret || !verifyTotp(u.twoFa.secret, body.code)) return send(res,400,{error:'Invalid code'}), true; u.twoFa.enabled=true; u.twoFa.recoveryCodes=Array.from({length:10},()=> crypto.randomBytes(3).toString('hex').toUpperCase().slice(0,5)+'-'+crypto.randomBytes(3).toString('hex').toUpperCase().slice(0,5)); saveDB(); return send(res,200,{ok:true, recoveryCodes:u.twoFa.recoveryCodes}), true; }
  if(p==='/api/security/2fa/disable'&&req.method==='POST'){ const u=need(); if(!u) return true; if(!verifyTotp(u.twoFa.secret, body.code)) return send(res,400,{error:'Invalid code'}), true; u.twoFa={enabled:false, secret:null, recoveryCodes:[]}; saveDB(); return send(res,200,{ok:true}), true; }
  if(p==='/api/security/antiphishing'&&req.method==='POST'){ const u=need(); if(!u) return true; u.antiPhishing=body.code||''; saveDB(); return send(res,200,{ok:true}), true; }
  if(p==='/api/security/whitelist'&&req.method==='POST'){ const u=need(); if(!u) return true; u.whitelist=u.whitelist||[]; if(body.action==='add'&&!u.whitelist.includes(body.address)) u.whitelist.push(body.address); if(body.action==='remove') u.whitelist=u.whitelist.filter(a=>a!==body.address); if(body.action==='only') u.whitelistOnly=!!body.enabled; saveDB(); return send(res,200,{ok:true, whitelist:u.whitelist, whitelistOnly:u.whitelistOnly}), true; }
  if(p==='/api/security/devices/revoke'&&req.method==='POST'){ const u=need(); if(!u) return true; db.devices=db.devices.filter(d=>!(d.id===body.deviceId&&d.userId===u.id)); saveDB(); return send(res,200,{ok:true}), true; }
  if(p==='/api/security/passkey/register'&&req.method==='POST'){ const u=need(); if(!u) return true; const {name, publicKeyJwk, credentialId}=body; db.passkeys.unshift({id:nid('pk'), userId:u.id, name:name||'Passkey', publicKeyJwk, credentialId, createdAt:now()}); saveDB(); return send(res,200,{ok:true}), true; }
  if(p==='/api/security/passkey/delete'&&req.method==='POST'){ const u=need(); if(!u) return true; db.passkeys=db.passkeys.filter(k=>!(k.id===body.passkeyId&&k.userId===u.id)); saveDB(); return send(res,200,{ok:true}), true; }
  if(p==='/api/security/passkey/challenge'){ const challenge=crypto.randomBytes(32).toString('base64url'); db.sessions.push({token:'chal_'+challenge, userId:'challenge', createdAt:now()}); return send(res,200,{challenge}), true; }
  if(p==='/api/security/passkey/login'&&req.method==='POST'){ const {email, credentialId, signature, challenge}=body; const u=db.users.find(x=>x.email===(email||'').toLowerCase()); const k=db.passkeys.find(x=>x.credentialId===credentialId&&x.userId===(u&&u.id)); if(!u||!k) return send(res,400,{error:'Passkey not found'}), true;
    try{ const pub=crypto.createPublicKey({key:k.publicKeyJwk, format:'jwk'}); const ok=crypto.verify('sha256', Buffer.from(challenge,'base64url'), pub, Buffer.from(signature,'base64url')); if(!ok) throw new Error('bad sig'); const token=crypto.randomBytes(24).toString('hex'); db.sessions.push({token,userId:u.id,createdAt:now(),device:'passkey'}); saveDB(); return send(res,200,{token, user:publicUser(u)}), true; }catch(e){ return send(res,400,{error:'Invalid passkey signature: '+e.message}), true; } }
  if(p==='/api/security/apikey'&&req.method==='POST'){ const u=need(); if(!u) return true; const secret='nx_'+crypto.randomBytes(24).toString('hex'); const k={id:nid('ak'), userId:u.id, label:body.label||'API Key', scope:body.scope||'read', secretHash:crypto.createHash('sha256').update(secret).digest('hex'), createdAt:now()}; db.apiKeys.unshift(k); saveDB(); return send(res,200,{ok:true, secret, note:'Shown once — store it safely'}), true; }
  if(p==='/api/security/apikey/revoke'&&req.method==='POST'){ const u=need(); if(!u) return true; db.apiKeys=db.apiKeys.filter(k=>!(k.id===body.keyId&&k.userId===u.id)); saveDB(); return send(res,200,{ok:true}), true; }
  if(p==='/api/security/apikey/test'&&req.method==='POST'){ const u=need(); if(!u) return true; const k=db.apiKeys.find(x=>x.id===body.keyId&&x.userId===u.id); if(!k) return send(res,404,{error:'Not found'}), true; const ok=crypto.createHash('sha256').update(body.secret||'').digest('hex')===k.secretHash; if(ok) k.lastUsed=now(); saveDB(); return send(res,200,{ok, valid:ok}), true; }
  // ---- sub-accounts & loans ----
  if(p==='/api/subaccounts'){ const u=need(); if(!u) return true; return send(res,200,{subAccounts:db.subAccounts.filter(s=>s.ownerId===u.id)}), true; }
  if(p==='/api/subaccounts/create'&&req.method==='POST'){ const u=need(); if(!u) return true; if(db.subAccounts.filter(s=>s.ownerId===u.id).length>=5) return send(res,400,{error:'Maximum 5 sub-accounts'}), true; const s={id:nid('sub'), ownerId:u.id, name:body.name||'Sub '+(db.subAccounts.filter(x=>x.ownerId===u.id).length+1), cash:0, createdAt:now()}; db.subAccounts.unshift(s); saveDB(); return send(res,200,{ok:true, subAccount:s}), true; }
  if(p==='/api/subaccounts/transfer'&&req.method==='POST'){ const u=need(); if(!u) return true; const s=db.subAccounts.find(x=>x.id===body.subAccountId&&x.ownerId===u.id); if(!s) return send(res,404,{error:'Not found'}), true; const amt=+body.amount; if(body.direction==='to-sub'){ if(u.cash<amt) return send(res,400,{error:'Insufficient cash'}), true; u.cash-=amt; s.cash+=amt; } else { if(s.cash<amt) return send(res,400,{error:'Insufficient sub-account cash'}), true; s.cash-=amt; u.cash+=amt; } saveDB(); return send(res,200,{ok:true}), true; }
  if(p==='/api/loans'){ const u=need(); if(!u) return true; return send(res,200,{loans:db.loans.filter(l=>l.userId===u.id)}), true; }
  if(p==='/api/loans/borrow'&&req.method==='POST'){ const u=need(); if(!u) return true; const {coinId, collateralAmount, borrowUsd}=body; const h=holdingsOf(u.id); const collValue=(+collateralAmount)*priceOf(coinId); if((h[coinId]||0)<+collateralAmount) return send(res,400,{error:'Insufficient collateral'}), true; const ltv=+borrowUsd/collValue; if(ltv>0.5) return send(res,400,{error:'Max LTV is 50%'}), true; h[coinId]-=+collateralAmount; u.cash+=+borrowUsd; const l={id:nid('loan'), userId:u.id, coinId, collateral:+collateralAmount, borrowUsd:+borrowUsd, ltv:+ltv.toFixed(3), status:'open', createdAt:now()}; db.loans.unshift(l); saveDB(); return send(res,200,{ok:true, loan:l}), true; }
  if(p==='/api/loans/repay'&&req.method==='POST'){ const u=need(); if(!u) return true; const l=db.loans.find(x=>x.id===body.loanId&&x.userId===u.id&&x.status==='open'); if(!l) return send(res,404,{error:'Not found'}), true; const days=(Date.now()-new Date(l.createdAt).getTime())/86400000; const interest=l.borrowUsd*0.0003*Math.max(0,days); const total=l.borrowUsd+interest; if(u.cash<total) return send(res,400,{error:'Insufficient cash'}), true; u.cash-=total; const h=holdingsOf(u.id); h[l.coinId]=(h[l.coinId]||0)+l.collateral; l.status='repaid'; saveDB(); return send(res,200,{ok:true, interest:+interest.toFixed(4)}), true; }
  // ---- support / chat / help / admin ----
  if(p==='/api/tickets'&&req.method==='GET'){ const u=need(); if(!u) return true; const list=['Admin','Support'].includes(u.role)? db.tickets : db.tickets.filter(t=>t.userId===u.id); return send(res,200,{tickets:list}), true; }
  if(p==='/api/tickets'&&req.method==='POST'){ const u=need(); if(!u) return true; const t={id:nid('tk'), userId:u.id, subject:body.subject, message:body.message, status:'open', createdAt:now()}; db.tickets.unshift(t); saveDB(); return send(res,200,{ok:true, ticket:t}), true; }
  if(p==='/api/tickets/update'&&req.method==='POST'){ const u=need(); if(!u) return true; if(!requireRole(u,res,['Admin','Support'])) return true; const t=db.tickets.find(x=>x.id===body.ticketId); if(!t) return send(res,404,{error:'Not found'}), true; t.status=body.status; t.reply=body.reply||t.reply; saveDB(); return send(res,200,{ok:true}), true; }
  if(p==='/api/chat'){ const u=need(); if(!u) return true; const conv=q.get('conversation')||'support'; return send(res,200,{messages:db.chats.filter(c=>c.conversation===conv&&(c.userId===u.id||['Admin','Support'].includes(u.role)))}), true; }
  if(p==='/api/chat/send'&&req.method==='POST'){ const u=need(); if(!u) return true; const m={id:nid('msg'), conversation:body.conversation||'support', userId:u.id, role:u.role, message:body.message, createdAt:now()}; db.chats.unshift(m); saveDB(); return send(res,200,{ok:true, message:m}), true; }
  if(p==='/api/chat/conversations'){ const u=need(); if(!u) return true; const convs=[...new Set(db.chats.map(c=>c.conversation))]; return send(res,200,{conversations:convs}), true; }
  if(p==='/api/admin/overview'){ const u=need(); if(!u) return true; if(!requireRole(u,res,['Admin'])) return true; return send(res,200,{totalUsers:db.users.length, usersByRole:db.users.reduce((a,x)=>(a[x.role]=(a[x.role]||0)+1,a),{}), totalTrades:db.trades.length, totalVolume:db.trades.reduce((s,t)=>s+t.amountUsd,0), listedAssets:SEEDED.length+db.labCoins.length, openTickets:db.tickets.filter(t=>t.status==='open').length, pendingKyc:db.kycApps.filter(a=>a.status==='Pending').length, recentUsers:db.users.slice(-10).map(publicUser)}), true; }
  if(p==='/api/networks'){ return send(res,200,{networks:NETWORKS}), true; }
  return false;
}

server.listen(PORT, ()=>{ console.log(`Nexus Exchange v13 running at http://localhost:${PORT} — PAPER TRADING ONLY`); });
