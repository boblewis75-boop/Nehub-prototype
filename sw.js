// NEHub offline support: keeps the app, its fonts, the sign-in code and the covers you've seen,
// so NEHub opens and works with no connection. Your changes are kept on the phone and sync when you're back online.
const V='nehub-v1';
const SHELL=['./','./index.html','./manifest.webmanifest','./icons/logo.svg','./icons/favicon-32.png','./icons/apple-touch-icon.png','./icons/icon-192.png','./icons/icon-512.png'];
const IMG='nehub-img-v1',MAX_IMG=400;

self.addEventListener('install',e=>{e.waitUntil(caches.open(V).then(c=>c.addAll(SHELL)).then(()=>self.skipWaiting()))});
self.addEventListener('activate',e=>{e.waitUntil(caches.keys().then(ks=>Promise.all(ks.filter(k=>k!==V&&k!==IMG).map(k=>caches.delete(k)))).then(()=>self.clients.claim()))});

async function trim(name,max){const c=await caches.open(name),ks=await c.keys();for(let i=0;i<ks.length-max;i++)await c.delete(ks[i])}

self.addEventListener('fetch',e=>{const req=e.request;if(req.method!=='GET')return;const u=new URL(req.url);
  // the app page itself: newest from the network, the saved copy when offline
  if(req.mode==='navigate'||(u.origin===location.origin&&/\/(index\.html)?$/.test(u.pathname))){
    e.respondWith(fetch(req).then(r=>{const cp=r.clone();caches.open(V).then(c=>c.put('./index.html',cp));return r}).catch(()=>caches.match('./index.html',{ignoreSearch:true})));return}
  // our own files, fonts and the Firebase sign-in code: saved copy first, refreshed in the background
  const code=u.origin===location.origin||/(^|\.)fonts\.(googleapis|gstatic)\.com$/.test(u.hostname)||(u.hostname==='www.gstatic.com'&&u.pathname.startsWith('/firebasejs/'));
  if(code){e.respondWith(caches.open(V).then(async c=>{const hit=await c.match(req);const net=fetch(req).then(r=>{if(r.ok||r.type==='opaque')c.put(req,r.clone());return r}).catch(()=>hit);return hit||net}));return}
  // cover art and disc pictures you've already seen
  if(req.destination==='image'){e.respondWith(caches.open(IMG).then(async c=>{const hit=await c.match(req);if(hit)return hit;
    try{const r=await fetch(req);if(r.ok||r.type==='opaque'){c.put(req,r.clone());trim(IMG,MAX_IMG)}return r}catch(err){return new Response('',{status:504})}}));return}
  // everything else (Discogs, MusicBrainz, Deezer, Firebase data, shop searches) needs the internet and goes straight to the network
});
