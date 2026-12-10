import{describeRead,paymentStats}from"./read-meta.js";
const REASONS=["Ok","Paused","NotAgent","BadSignature","NotEnoughApprovers","Expired","Revoked","UsesExhausted","TokenMismatch","RecipientMismatch","RecipientNotAllowed","ZeroAmount","AmountAboveApproval","CapExceeded","DailyLimitExceeded","InsufficientBalance"];
const short=(a)=>a.slice(0,6)+"…"+a.slice(-4);
const amt=(w)=>{const n=Number(BigInt(w)/10n**16n)/100;return n.toLocaleString("en-GB",{maximumFractionDigits:2})};
const tokens=(n)=>Number(n)===1?"test token":"test tokens";
const canon=(v)=>Array.isArray(v)?"["+v.map(canon).join(",")+"]":v&&typeof v==="object"?"{"+Object.keys(v).sort().map(k=>JSON.stringify(k)+":"+canon(v[k])).join(",")+"}":JSON.stringify(v);
async function sha256(s){const b=await crypto.subtle.digest("SHA-256",new TextEncoder().encode(s));return[...new Uint8Array(b)].map(x=>x.toString(16).padStart(2,"0")).join("")}
// Build DOM nodes; every string child is inserted as text, never parsed as HTML.
function h(tag,attrs,...kids){const el=document.createElement(tag);for(const [k,v] of Object.entries(attrs||{})){if(v==null||v===false)continue;if(k==="class")el.className=v;else el.setAttribute(k,v)}
 for(const c of kids.flat()){if(c==null||c===false)continue;el.append(c instanceof Node?c:document.createTextNode(String(c)))}return el}
const isHex=(s,n)=>typeof s==="string"&&new RegExp(`^0x[0-9a-fA-F]{${n}}$`).test(s);
const scan=(href)=>h("a",{class:"m",href,target:"_blank",rel:"noopener"});

// The header pill names the newest vault decision, dated from its block on BSC testnet.
// The API dates it (latest.at); an older response without that field falls back to one block read.
async function lastDecision(events,latest){const el=document.getElementById("liveTxt");if(!el||!events.length)return;
 const block=Math.max(...events.map(e=>Number(e.block)).filter(Number.isInteger));if(!Number.isFinite(block))return;
 try{let t=latest&&Number(latest.block)===block&&latest.at?Date.parse(latest.at)/1000:NaN;
  if(!Number.isFinite(t)){const r=await fetch("https://bsc-prebsc-dataseed.bnbchain.org",{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({jsonrpc:"2.0",id:1,method:"eth_getBlockByNumber",params:["0x"+block.toString(16),false]})}).then(x=>x.json());
   t=parseInt(r&&r.result&&r.result.timestamp,16)}
  if(!Number.isFinite(t))return;const d=new Date(t*1000);
  const today=new Date().toISOString().slice(0,10)===d.toISOString().slice(0,10);
  el.textContent="Last decision "+(today?d.toISOString().slice(11,16)+" UTC":d.toLocaleDateString("en-GB",{day:"numeric",month:"short",timeZone:"UTC"}));
  document.getElementById("live").title="Newest vault decision: block "+block.toLocaleString("en-GB")+", "+d.toISOString().slice(0,16).replace("T"," ")+" UTC";
 }catch{}}
const [ev,recs]=await Promise.all([fetch("/api/events").then(r=>r.json()).catch(()=>({error:"Could not read BSC testnet right now. Try again in a minute."})),fetch("/records.json").then(r=>r.json()).catch(()=>[])]);
const byTx=new Map(recs.map(r=>[r.tx,r]));
const list=document.getElementById("list");
const setStat=(id,v)=>{const el=document.getElementById(id);if(el)el.textContent=String(v)};
setStat("sSeal",recs.length||"n/a");
if(ev.error){document.getElementById("meta").textContent="";["sPaid","sRef","sApproved","sWd"].forEach(id=>setStat(id,"n/a"));const rw=document.getElementById("readWarn");if(rw)rw.hidden=true;const again=h("button",{class:"btn",type:"button"},"Try again");again.addEventListener("click",()=>location.reload());list.replaceChildren(h("div",{class:"skel err",role:"status"},String(ev.error)," ",again));}
else{
 const events=ev.events.filter(e=>isHex(e.tx,64)&&isHex(e.recipient,40));
 const paid=events.filter(e=>e.kind==="paid"),ref=events.filter(e=>e.kind==="refused");
 setStat("sPaid",paid.length);setStat("sRef",ref.length);
 // "P of P": every payment event names a recipient under a signed approval (the vault pays only a match).
 // Owner withdrawals are a different event and are counted apart, never inside the payments.
 const ps=paymentStats(events);setStat("sApproved",ps.toApprovedRecipient+" of "+ps.paid);
 setStat("sWd",Array.isArray(ev.withdrawals)?ev.withdrawals.length:"n/a");
 // The line names what was read and how. A read that is not confirmed complete never says "live" and carries a visible warning.
 const rd=describeRead(ev,events.length);
 document.getElementById("meta").textContent=rd.text;
 const warn=document.getElementById("readWarn");if(warn){warn.hidden=!rd.warning;warn.textContent=rd.warning||""}
 if(ev.source!=="snapshot")lastDecision(events,ev.latest);else{const t=document.getElementById("liveTxt");if(t)t.textContent="BSC testnet snapshot"}
 if(!events.length)list.replaceChildren(h("div",{class:"skel empty"},"No vault decisions in this block range yet. New payments and refusals appear here as the chain records them."));
 else list.replaceChildren(...events.map((e,i)=>{const tx=e.tx.toLowerCase();const rec=byTx.get(tx);const isPaid=e.kind==="paid";const url="https://testnet.bscscan.com/tx/"+tx;
  const link=scan(url);link.textContent=short(tx)+" ↗";
  return h("div",{class:"row",id:"tx-"+tx,"data-kind":isPaid?"paid":"refused","data-i":String(i)},
   h("span",null,h("span",{class:"badge "+(isPaid?"paid":"refused")},isPaid?"Paid":"Refused")),
   h("span",null,isPaid?"Recipient":(REASONS[e.reason]||"Refused")," ",h("span",{class:"m"},(isPaid?"":"to ")+short(e.recipient))),
   h("span",{class:"num hide"},amt(e.amount)," ",h("span",{class:"muted"},tokens(Number(BigInt(e.amount)/10n**16n)/100))),
   h("span",{class:"hide"},link),
   h("span",null,rec?h("button",{class:"btn seal","data-tx":tx,type:"button"},"Seal record"):h("a",{class:"btn",href:url,target:"_blank",rel:"noopener"},"BscScan")));
 }));
}
const tick=(ok)=>h("span",{class:ok?"ok":"bad"},ok?"✓":"✕");
document.addEventListener("click",async(evt)=>{const b=evt.target.closest(".btn.seal");if(!b)return;const row=b.closest(".row");const open=row.querySelector(".check");if(open){open.remove();return}
 const r=byTx.get(b.dataset.tx);if(!r)return;const el=h("div",{class:"check"},"Checking…");row.appendChild(el);
 const hsh=await sha256(canon(r.args));const hashOk=hsh===r.record.args_hash;const txOk=String(r.args.tx_hash).toLowerCase()===b.dataset.tx;
 let log;try{const p=await fetch("/api/proof?id="+encodeURIComponent(r.record.action_id)).then(x=>x.json());log=Number.isInteger(p.leaf_index)&&Number.isInteger(p.tree_size)?[tick(true)," Seal's public log reports leaf "+p.leaf_index.toLocaleString()+" of "+p.tree_size.toLocaleString()+" (read through this site's proxy; the inclusion proof is not verified here)"]:[tick(false)," The log reports no leaf for this record"]}catch{log=["Log unavailable right now"]}
 const vOut=String(r.args.vault_outcome||""),vReason=String(r.args.vault_reason||"");
 el.replaceChildren(
  h("p",{class:"verdictLine"},h("b",null,"Vault verdict: "),h("span",{class:vOut==="Executed"?"ok":"bad"},vOut==="Executed"?"Paid":(vOut||"unknown")),vOut==="Executed"?" (signed as Executed)":vReason?", "+vReason:""," · ",h("b",null,"Seal: "),"recorded the vault's decision after it happened (signed record, written once the transaction was on chain)"),
  h("ul",null,
   h("li",null,tick(txOk)," The record names this exact transaction"),
   h("li",null,tick(hashOk)," SHA-256 of the record's arguments matches its signed hash (computed in your browser)"),
   h("li",null,...log),
   h("li",{class:"muted"},"Check the Ed25519 signature offline: ",h("span",{class:"m"},"npx aqta-verify-receipt record.json --profile action-1 --key 9Y3Eiq6V8QjRDUM5nPqSwKIOPQaoEU4SbagfYFdvWa4")," · record id ",h("span",{class:"m"},String(r.record.action_id)))),
  h("p",{class:"note"},"Seal signed a record of the vault's decision after it landed on chain. outcome ALLOWED means Seal accepted the record; the vault's verdict (Paid, signed as Executed, or Refused, with its reason) is inside the signed arguments."));
});

document.addEventListener("click",(evt)=>{const a=evt.target.closest(".side a.k");if(!a)return;evt.preventDefault();if(!expanded){expanded=true;applyFilter()}const row=document.getElementById(a.getAttribute("href").slice(1));if(!row)return;
 row.scrollIntoView({behavior:"smooth",block:"center"});row.classList.add("hl");setTimeout(()=>row.classList.remove("hl"),1600);const s=row.querySelector(".btn.seal");if(s&&!row.querySelector(".check"))s.click();});

const reduce=matchMedia("(prefers-reduced-motion: reduce)").matches;
// Without WebGL (phones, reduced motion, no chain data) the canvas would stay blank, so the panel is hidden.
const draw2d=()=>{document.getElementById("viz").classList.add("flat")};
if(ev.error)draw2d();
else{
 const c=document.getElementById("c3d");
 if(reduce||innerWidth<700||!window.WebGLRenderingContext){draw2d();}
 else (window.requestIdleCallback||((f)=>setTimeout(f,300)))(()=>import("./hero3d.js").then(m=>m.startHero(c,ev.events)).catch(draw2d));
}
let filt="all",qv="";
// The list starts with the latest SHOW decisions; filters, search and the side links reach every row.
const SHOW=12;let expanded=false;
const moreBtn=h("button",{class:"more hidden",type:"button"});document.getElementById("list").after(moreBtn);
function applyFilter(){const rows=[...document.querySelectorAll("#list .row")];const capped=!expanded&&filt==="all"&&!qv;
 rows.forEach((r,i)=>{const ok=(filt==="all"||r.dataset.kind===filt)&&(!qv||r.id.includes(qv))&&(!capped||i<SHOW);r.classList.toggle("hidden",!ok)});
 moreBtn.textContent=`Show all ${rows.length} decisions`;moreBtn.classList.toggle("hidden",!capped||rows.length<=SHOW)}
moreBtn.addEventListener("click",()=>{expanded=true;applyFilter()});
applyFilter();
document.addEventListener("click",e=>{const b=e.target.closest(".chip2");if(!b)return;document.querySelectorAll(".chip2").forEach(x=>x.classList.toggle("on",x===b));filt=b.dataset.f;applyFilter();});
document.getElementById("q").addEventListener("input",e=>{qv=e.target.value.trim().toLowerCase();applyFilter();});

const SUP="0xc2177666CF501222986A3c447f03327F9D366cc6";
const rnd=()=>"0x"+[...crypto.getRandomValues(new Uint8Array(20))].map(b=>b.toString(16).padStart(2,"0")).join("");
// Address poisoning: same leading and trailing six characters as the approved wallet, a different middle.
const sup=SUP.toLowerCase();
const look=()=>{const m=[...crypto.getRandomValues(new Uint8Array(28))].map(b=>(b%16).toString(16)).join("");const v=sup.slice(0,8)+m+sup.slice(-6);return v===sup?look():v};
const isLook=(w)=>{const v=w.toLowerCase();return v!==sup&&v.slice(0,8)===sup.slice(0,8)&&v.slice(-6)===sup.slice(-6)};
const short6=(w)=>w.slice(0,8)+"…"+w.slice(-6);
const tw=document.getElementById("tw"),ta=document.getElementById("ta"),tf=document.getElementById("tf"),tv=document.getElementById("tv");
tw.value=rnd();
const EXPLAIN={RecipientMismatch:"That wallet is not the one the person approved.",AmountAboveApproval:"More than the approved ceiling of 3,400.",BadSignature:"The approval was not signed by an approver.",ZeroAmount:"Zero is not a payment.",Expired:"The approval has expired.",UsesExhausted:"The approval has already been used.",Paused:"The vault is paused.",Ok:"Exactly what the person approved: the vault would pay this once."};
const VAULT="0x190d9e1a4d9193371aa7b884db61bd93e71ae146";
const big=(t)=>h("div",{class:"big"},t),ex=(t)=>h("div",{class:"ex"},t);
// Shows the exact read the answer came from, and the same request as a command anyone can run.
function callBox(w,a,forged,call){const url=`${location.origin}/api/check?recipient=${encodeURIComponent(w)}&amount=${encodeURIComponent(a)}&forge=${forged?1:0}`;const cmd=`curl "${url}"`;
 const vl=scan("https://testnet.bscscan.com/address/"+VAULT+"#readContract");vl.textContent=short(VAULT)+" ↗";
 const cp=h("button",{class:"btn cpy",type:"button","data-copy":cmd},"Copy");
 const blk=call&&Number.isInteger(call.block)?"block "+call.block.toLocaleString("en-GB"):"the latest block";
 // The raw eth_call goes straight to the public BSC testnet RPC, so it can be repeated without this site.
 const raw=call&&typeof call.curl==="string"?h("button",{class:"btn cpy",type:"button","data-copy":call.curl},"Copy raw eth_call"):null;
 return h("div",{class:"call"},h("p",null,"Answered by ",h("span",{class:"m"},"check()")," on vault ",vl,", an eth_call on BSC testnet at ",blk,"."),h("p",{class:"run"},h("b",null,"Run it yourself"),cp,raw),h("pre",null,h("code",null,cmd)))}
async function ask(){tv.className="verdict";tv.replaceChildren(big("Asking the vault…"));
 try{const r=await fetch(`/api/check?recipient=${encodeURIComponent(tw.value.trim())}&amount=${encodeURIComponent(ta.value.trim())}&forge=${tf.checked?1:0}`).then(x=>x.json());
  if(r.error){tv.replaceChildren(big("Check the input"),ex(String(r.error)));return}
  const reason=String(r.reason);
  tv.className="verdict "+(r.wouldPay?"yes":"no");
  const w=tw.value.trim(),a=ta.value.trim(),wBad=w.toLowerCase()!==SUP.toLowerCase(),aBad=Number(a)>3400,sBad=tf.checked;
  tv.replaceChildren(big(r.wouldPay?"Would pay":"Refused"),h("div",{class:"why"},reason),ex(reason==="RecipientMismatch"&&isLook(w)?"A lookalike: it starts and ends like the approved wallet, but the middle differs, so it is a different address.":(EXPLAIN[reason]||"The vault refused this request. It reports the first check that failed.")),
   h("div",{class:"cmp"},
    h("div",null,h("b",null,"The AI asked"),h("span",{class:"m"+(wBad?" bad":"")},isLook(w)?w:short6(w)),h("br"),h("span",{class:"m"+(aBad?" bad":"")},Number(a).toLocaleString("en-GB")+" "+tokens(a)),h("br"),h("span",{class:"m"+(sBad?" bad":"")},sBad?"forged signature":"approver's signature")),
    h("div",null,h("b",null,"The person approved"),h("span",{class:"m"},w&&isLook(w)?"Kowloon Ceramics (invented) "+sup:"Kowloon Ceramics (invented) "+short6(sup)),h("br"),h("span",{class:"m"},"up to 3,400 test tokens, once"),h("br"),h("span",{class:"m"},"signed by the approver"))),
   callBox(w,a,tf.checked,r.call));
 }catch{tv.replaceChildren(big("Try again"),ex("The vault could not be reached."))}}
document.getElementById("tgo").addEventListener("click",ask);
document.querySelector(".presets").addEventListener("click",e=>{const b=e.target.closest("button");if(!b)return;const p=b.dataset.p;
 if(p==="wallet"){tw.value=rnd();ta.value="3400";tf.checked=false}
 if(p==="lookalike"){tw.value=look();ta.value="3400";tf.checked=false}
 if(p==="amount"){tw.value=SUP;ta.value="3900";tf.checked=false}
 if(p==="forge"){tw.value=SUP;ta.value="3400";tf.checked=true}
 if(p==="real"){tw.value=SUP;ta.value="3400";tf.checked=false}
 ask();});

document.getElementById("vbtn").addEventListener("click",()=>{if(!expanded){expanded=true;applyFilter()}const row=document.getElementById("tx-0xc7aca06e38fa998ef560676453cb1d37531135ff0b72a93c71fdd6c33e79dd7e")||document.querySelector(".btn.seal")?.closest(".row");if(!row)return;row.scrollIntoView({behavior:"smooth",block:"center"});row.classList.add("hl");setTimeout(()=>row.classList.remove("hl"),1600);const s=row.querySelector(".btn.seal");if(s&&!row.querySelector(".check"))s.click();});

// Copy buttons: install line in the hero, verify commands, run-it-yourself curl.
document.addEventListener("click",async(e)=>{const b=e.target.closest("[data-copy]");if(!b)return;const msg=document.getElementById("copyMsg");
 try{await navigator.clipboard.writeText(b.dataset.copy);const lab=b.querySelector(".cp")||b;const old=lab.textContent;lab.textContent="Copied";if(msg)msg.textContent="Copied to clipboard";setTimeout(()=>{lab.textContent=old;if(msg)msg.textContent=""},1600)}
 catch{if(msg)msg.textContent="Copy failed. Select the text instead."}});

// Live strip under the hero: the three newest vault decisions from the same chain read as the list below,
// and the newest Atlas price run when the hourly job has published one. Text only, never parsed as HTML.
{const ol=document.getElementById("stripList");
 if(ol){
  if(ev.error)ol.replaceChildren(h("li",{class:"stripSk"},"BSC testnet could not be read right now."));
  else{const evs=ev.events.filter(e=>isHex(e.tx,64)&&Number.isInteger(Number(e.block))).sort((a,b)=>Number(b.block)-Number(a.block)||Number(b.logIndex||0)-Number(a.logIndex||0)).slice(0,3);
   if(!evs.length)ol.replaceChildren(h("li",{class:"stripSk"},"No vault decisions in this block range yet."));
   else ol.replaceChildren(...evs.map(e=>{const p=e.kind==="paid";const tx=e.tx.toLowerCase();
    return h("li",null,h("span",{class:"badge "+(p?"paid":"refused")},p?"Paid":"Refused"),p?null:h("span",null,REASONS[e.reason]||"Refused"),
     h("a",{href:"https://testnet.bscscan.com/tx/"+tx,target:"_blank",rel:"noopener"},short(tx)+" ↗",h("span",{class:"sr"}," (opens in a new tab)")))}));}}
 const at=document.getElementById("stripAtlas");
 if(at)fetch("/api/atlas-runs").then(r=>r.ok?r.json():null).then(d=>{const runs=d&&Array.isArray(d.runs)?d.runs.filter(r=>r&&Number.isFinite(Date.parse(r.started_at))):[];if(!runs.length)return;
  const run=runs.sort((a,b)=>Date.parse(b.started_at)-Date.parse(a.started_at))[0];const t=Date.parse(run.started_at);const vs=run.vault&&run.vault.status;
  const out=vs==="paid"?"paid":vs==="refused"?"refused":run.decision&&run.decision.action==="hold"?"held":"no payment";
  const when=new Date(t).toISOString().slice(0,16).replace("T"," ")+" UTC";
  at.replaceChildren(h("a",{href:"atlas.html"},"Atlas run "+when+": "+out))}).catch(()=>{});
}
