import{describeRead,paymentStats}from"./read-meta.js";
const REASONS=["Ok","Paused","NotAgent","BadSignature","NotEnoughApprovers","Expired","Revoked","UsesExhausted","TokenMismatch","RecipientMismatch","RecipientNotAllowed","ZeroAmount","AmountAboveApproval","CapExceeded","DailyLimitExceeded","InsufficientBalance"];
const short=(a)=>a.slice(0,6)+"…"+a.slice(-4);
const tokens=(n)=>Number(n)===1?"test token":"test tokens";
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
const ev=await fetch("/api/events").then(r=>r.json()).catch(()=>({error:"Could not read BSC testnet right now. Try again in a minute."}));
const setStat=(id,v)=>{const el=document.getElementById(id);if(el)el.textContent=String(v)};
const meta=document.getElementById("meta");
if(ev.error){["sRef","sApproved","sWd"].forEach(id=>setStat(id,"n/a"));const rw=document.getElementById("readWarn");if(rw){rw.textContent=String(ev.error);rw.hidden=false}if(meta)meta.textContent=""}
else{
 const events=ev.events.filter(e=>isHex(e.tx,64)&&isHex(e.recipient,40));
 const ref=events.filter(e=>e.kind==="refused");
 setStat("sRef",ref.length);
 // "P of P": every payment event names a recipient under a signed approval (the vault pays only a match).
 // Owner withdrawals are a different event and are counted apart, never inside the payments.
 const ps=paymentStats(events);setStat("sApproved",ps.toApprovedRecipient+" of "+ps.paid);
 setStat("sWd",Array.isArray(ev.withdrawals)?ev.withdrawals.length:"n/a");
 // The line names what was read and how. A read that is not confirmed complete never says "live" and carries a visible warning.
 const rd=describeRead(ev,events.length);
 if(meta)meta.textContent=rd.text;
 const warn=document.getElementById("readWarn");if(warn){warn.textContent=rd.warning||"";warn.hidden=!rd.warning}
 if(ev.source!=="snapshot")lastDecision(events,ev.latest);else{const t=document.getElementById("liveTxt");if(t)t.textContent="BSC testnet snapshot"}
}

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
  at.replaceChildren(h("a",{href:"atlas.html"},"Atlas run "+when+": "+out));at.hidden=false}).catch(()=>{});
}
