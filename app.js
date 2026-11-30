/* Meu Roteiro — PWA de itinerário com dados locais criptografados. */
const $ = (selector, root = document) => root.querySelector(selector);
const app = $('#app');
const enc = new TextEncoder(), dec = new TextDecoder();
const uid = () => crypto.randomUUID();
const esc = value => String(value ?? '').replace(/[&<>"']/g, char => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[char]));

const dbp = new Promise((resolve, reject) => {
  const request = indexedDB.open('roteiro', 1);
  request.onupgradeneeded = () => request.result.createObjectStore('kv');
  request.onsuccess = () => resolve(request.result);
  request.onerror = () => reject(request.error);
});
function idb(mode, operation) {
  return dbp.then(db => new Promise((resolve, reject) => {
    const tx = db.transaction('kv', mode), store = tx.objectStore('kv');
    const request = operation(store);
    tx.oncomplete = () => resolve(request?.result);
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error || new Error('Operação cancelada'));
  }));
}
const kvGet = key => idb('readonly', store => store.get(key));
const kvSet = (key, value) => idb('readwrite', store => store.put(value, key));
const kvDelete = key => idb('readwrite', store => store.delete(key));

let KEY = null;
async function deriveKey(password, salt) {
  const base = await crypto.subtle.importKey('raw', enc.encode(password), 'PBKDF2', false, ['deriveKey']);
  return crypto.subtle.deriveKey({name:'PBKDF2', salt, iterations:250000, hash:'SHA-256'}, base,
    {name:'AES-GCM', length:256}, false, ['encrypt','decrypt']);
}
async function encrypt(bytes) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const data = await crypto.subtle.encrypt({name:'AES-GCM', iv}, KEY, bytes);
  return {iv, data};
}
async function decrypt(record) {
  return crypto.subtle.decrypt({name:'AES-GCM', iv:record.iv}, KEY, record.data);
}
let DB = {stops:[]};
const save = async () => kvSet('data', await encrypt(enc.encode(JSON.stringify(DB))));

async function showLogin() {
  $('#lockBtn').style.display = 'none';
  const meta = await kvGet('meta');
  app.innerHTML = `<div class="card"><h3>${meta ? 'Digite sua senha' : 'Crie sua senha de acesso'}</h3>
    <input id="pw" type="password" placeholder="Senha" autocomplete="current-password">
    ${meta ? '' : '<input id="pw2" type="password" placeholder="Repita a senha" autocomplete="new-password">'}
    <button id="go">${meta ? 'Entrar' : 'Criar e entrar'}</button><p class="muted" id="msg"></p>
    ${meta ? '' : '<small>A senha não pode ser recuperada: os dados ficam criptografados neste aparelho.</small>'}</div>`;
  $('#go').onclick = async () => {
    const password = $('#pw').value;
    if (password.length < 6) return ($('#msg').textContent = 'Use ao menos 6 caracteres.');
    if (!meta) {
      if (password !== $('#pw2').value) return ($('#msg').textContent = 'As senhas não conferem.');
      const salt = crypto.getRandomValues(new Uint8Array(16));
      KEY = await deriveKey(password, salt);
      await kvSet('meta', {salt}); DB = {stops:[]}; await save();
    } else {
      KEY = await deriveKey(password, meta.salt);
      try { DB = JSON.parse(dec.decode(await decrypt(await kvGet('data')))); }
      catch { KEY = null; return ($('#msg').textContent = 'Senha incorreta.'); }
    }
    $('#lockBtn').style.display = ''; renderList();
  };
}
$('#lockBtn').onclick = () => { KEY = null; DB = {stops:[]}; showLogin(); };

function renderList() {
  app.classList.remove('wide');
  const stops = [...DB.stops].sort((a,b) => (a.date || '').localeCompare(b.date || '') || (a.time || '').localeCompare(b.time || ''));
  app.innerHTML = `<div class="card"><h3>Nova parada</h3>
    <input id="name" placeholder="Local (ex.: Mercado de Pinheiros, São Paulo)"><label for="date">Data</label><input id="date" type="date">
    <label for="time">Horário</label><input id="time" type="time">
    <div class="row"><button id="add">Buscar local e adicionar</button><button id="addGps" class="sec">Usar minha posição</button></div><p class="muted" id="msg"></p></div>
    <h3>Roteiro</h3>${stops.map(s => `<div class="card"><b>${esc(s.title)}</b><br><small>${esc(s.date || 'sem data')}${s.time ? ` · ${esc(s.time)}` : ''} · 📎 ${(s.docs||[]).length} · 💡 ${(s.tips||[]).length}</small><br><button class="small" data-open="${s.id}">Abrir</button></div>`).join('') || '<p class="muted">Nenhuma parada ainda.</p>'}`;
  $('#add').onclick = async () => {
    const query = $('#name').value.trim(); if (!query) return;
    $('#msg').textContent = 'Buscando…';
    try {
      const response = await fetch('https://nominatim.openstreetmap.org/search?format=json&limit=1&q=' + encodeURIComponent(query));
      const results = await response.json();
      if (!results.length) return ($('#msg').textContent = 'Local não encontrado.');
      await addStop(query, $('#date').value, $('#time').value, +results[0].lat, +results[0].lon);
    } catch { $('#msg').textContent = 'Sem internet: não foi possível buscar o local.'; }
  };
  $('#addGps').onclick = () => navigator.geolocation.getCurrentPosition(
    position => addStop($('#name').value.trim() || 'Minha posição', $('#date').value, $('#time').value, position.coords.latitude, position.coords.longitude),
    () => ($('#msg').textContent = 'Não consegui obter a localização.'));
  app.querySelectorAll('[data-open]').forEach(button => button.onclick = () => renderStop(button.dataset.open));
}
async function addStop(title, date, time, lat, lon) {
  DB.stops.push({id:uid(), title, date, time, lat, lon, notes:'', docs:[], tips:[], nearby:null, customPlaces:[], photoSearchDone:false});
  await save(); renderList();
}

let activePhotoUrl = null;
function releasePhotoUrl() { if (activePhotoUrl) URL.revokeObjectURL(activePhotoUrl); activePhotoUrl = null; }
function renderStop(id, tab = 'docs') {
  const stop = DB.stops.find(item => item.id === id); if (!stop) return renderList();
  releasePhotoUrl(); app.classList.add('wide');
  const mapUrl = `https://www.google.com/maps?q=${encodeURIComponent(`${stop.lat},${stop.lon}`)}&output=embed`;
  app.innerHTML = `<button class="small sec" id="back">← Voltar</button><div class="stop-layout"><section class="stop-main"><div class="card"><h3>${esc(stop.title)}</h3>
    <small>${esc(stop.date || 'Sem data')}${stop.time ? ` · ${esc(stop.time)}` : ''} · ${stop.lat.toFixed(4)}, ${stop.lon.toFixed(4)}</small>
    <textarea id="notes" rows="3" placeholder="Notas">${esc(stop.notes)}</textarea>
    <button class="small" id="saveNotes">Salvar notas</button><button class="small sec" id="del" style="background:#a33">Excluir parada</button></div>
    <div class="row tabs"><button data-t="docs" class="${tab==='docs'?'on':''}">📎 Documentos</button><button data-t="near" class="${tab==='near'?'on':''}">📍 Perto daqui</button><button data-t="tips" class="${tab==='tips'?'on':''}">💡 Minhas dicas</button></div><div id="tab"></div></section>
    <aside class="stop-side"><div class="card"><h3>📷 Foto do local</h3><div id="photoArea"><p class="muted">Carregando foto…</p></div><button id="findPhoto" class="small sec">Buscar foto online</button><label for="photoFile">Ou escolha uma foto do aparelho</label><input id="photoFile" type="file" accept="image/*"><p id="photoStatus" class="muted">A busca usa imagens do Wikimedia Commons. Confira se a foto corresponde ao local.</p></div>
    <div class="card"><h3>🗺️ Mapa</h3><iframe title="Mapa do local no Google Maps" src="${mapUrl}" loading="lazy" referrerpolicy="no-referrer-when-downgrade" allowfullscreen></iframe><a target="_blank" rel="noopener noreferrer" href="https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(`${stop.lat},${stop.lon}`)}">Abrir no Google Maps</a></div></aside></div>`;
  $('#back').onclick = renderList;
  $('#saveNotes').onclick = async () => { stop.notes = $('#notes').value; await save(); };
  $('#del').onclick = async () => {
    if (!confirm('Excluir esta parada e seus anexos?')) return;
    for (const doc of (stop.docs||[])) await kvDelete('f:' + doc.id);
    await kvDelete('p:' + stop.id);
    DB.stops = DB.stops.filter(item => item.id !== id); await save(); renderList();
  };
  app.querySelectorAll('[data-t]').forEach(button => button.onclick = () => renderStop(id, button.dataset.t));
  ({docs:tabDocs, near:tabNear, tips:tabTips})[tab](stop);
  setupStopPhoto(stop);
}

function cleanText(value) { return new DOMParser().parseFromString(String(value||''), 'text/html').body.textContent.trim(); }
function validHttpUrl(value) { try { const url=new URL(value); return ['http:','https:'].includes(url.protocol)?url.href:''; } catch { return ''; } }
async function showStopPhoto(stop) {
  const area=$('#photoArea'); if(!area) return;
  try {
    const record=await kvGet('p:'+stop.id);
    if(!record) { area.innerHTML='<p class="muted">Ainda não há foto salva para este local.</p>'; return; }
    const bytes=await decrypt(record), blob=new Blob([bytes],{type:stop.photo?.type||'image/jpeg'});
    releasePhotoUrl(); activePhotoUrl=URL.createObjectURL(blob);
    const source=validHttpUrl(stop.photo?.sourceUrl);
    area.innerHTML=`<img class="place-photo" src="${activePhotoUrl}" alt="${esc(stop.photo?.name||`Foto de ${stop.title}`)}">${stop.photo?.credit?`<small>Crédito: ${esc(stop.photo.credit)}${stop.photo.license?` · ${esc(stop.photo.license)}`:''}</small>`:''}${source?`<br><a target="_blank" rel="noopener noreferrer" href="${esc(source)}">Fonte da imagem</a>`:''}`;
  } catch { area.innerHTML='<p class="muted">Não foi possível abrir a foto salva.</p>'; }
}
async function searchStopPhoto(stop) {
  const status=$('#photoStatus'), button=$('#findPhoto');
  if(status) status.textContent='Procurando uma foto…'; if(button) button.disabled=true;
  try {
    const api='https://commons.wikimedia.org/w/api.php?action=query&generator=search&gsrnamespace=6&gsrlimit=8&gsrsearch='+encodeURIComponent(stop.title)+'&prop=imageinfo&iiprop=url|extmetadata&iiurlwidth=1000&format=json&origin=*';
    const response=await fetch(api); if(!response.ok) throw new Error('Busca indisponível');
    const result=await response.json();
    const pages=Object.values(result.query?.pages||{});
    const candidate=pages.find(page=>page.imageinfo?.[0]?.thumburl||page.imageinfo?.[0]?.url);
    if(!candidate) { stop.photoSearchDone=true; await save(); if(status)status.textContent='Nenhuma foto encontrada. Você pode escolher uma foto do aparelho ou tentar novamente.'; return; }
    const info=candidate.imageinfo[0], imageUrl=validHttpUrl(info.thumburl||info.url);
    if(!imageUrl) throw new Error('Endereço de imagem inválido');
    const imageResponse=await fetch(imageUrl); if(!imageResponse.ok)throw new Error('Imagem indisponível');
    const blob=await imageResponse.blob();
    if(!blob.type.startsWith('image/')||blob.size>12*1024*1024)throw new Error('Imagem fora do limite aceito');
    const meta=info.extmetadata||{};
    const credit=cleanText(meta.Artist?.value||meta.Credit?.value||'Wikimedia Commons');
    const license=cleanText(meta.LicenseShortName?.value||'');
    await kvSet('p:'+stop.id,await encrypt(await blob.arrayBuffer()));
    stop.photo={name:candidate.title.replace(/^File:/,''),type:blob.type,credit,license,sourceUrl:info.descriptionurl||info.url,origin:'commons'};
    stop.photoSearchDone=true; await save(); await showStopPhoto(stop);
    if(status)status.textContent='Foto salva e disponível offline neste aparelho. Confira se corresponde ao local.';
  } catch {
    if(status)status.textContent='Não foi possível buscar a foto. Verifique a internet ou escolha uma imagem do aparelho.';
  } finally { if(button)button.disabled=false; }
}
function setupStopPhoto(stop) {
  showStopPhoto(stop);
  $('#findPhoto').onclick=()=>searchStopPhoto(stop);
  $('#photoFile').onchange=async event=>{
    const file=event.target.files?.[0]; if(!file)return;
    if(!file.type.startsWith('image/')||file.size>12*1024*1024){$('#photoStatus').textContent='Escolha uma imagem com até 12 MB.';return;}
    try {
      await kvSet('p:'+stop.id,await encrypt(await file.arrayBuffer()));
      stop.photo={name:file.name,type:file.type,credit:'Foto escolhida do aparelho',license:'',sourceUrl:'',origin:'local'};
      await save(); await showStopPhoto(stop); $('#photoStatus').textContent='Foto salva e disponível offline neste aparelho.';
    } catch { $('#photoStatus').textContent='Não foi possível salvar a foto neste aparelho.'; }
  };
  if(!stop.photoSearchDone&&!stop.photo) searchStopPhoto(stop);
}
function tabDocs(stop) {
  $('#tab').innerHTML = `<div class="card"><input type="file" id="file" multiple accept="application/pdf,image/*,.doc,.docx,.txt"><small>Ex.: confirmação de hotel, ingressos, passeios.</small></div>
    ${stop.docs.map(doc => `<div class="card row" style="align-items:center"><span style="flex:1">📄 ${esc(doc.name)}</span><button class="small" data-view="${doc.id}">Abrir</button><button class="small sec" data-rm="${doc.id}">✕</button></div>`).join('')}`;
  $('#file').onchange = async event => {
    for (const file of event.target.files) {
      const id = uid(); await kvSet('f:' + id, await encrypt(await file.arrayBuffer()));
      stop.docs.push({id, name:file.name, type:file.type});
    }
    await save(); renderStop(stop.id, 'docs');
  };
  $('#tab').querySelectorAll('[data-view]').forEach(button => button.onclick = async () => {
    const doc = stop.docs.find(item => item.id === button.dataset.view);
    const bytes = await decrypt(await kvGet('f:' + doc.id));
    const url = URL.createObjectURL(new Blob([bytes], {type:doc.type || 'application/octet-stream'}));
    window.open(url, '_blank', 'noopener'); setTimeout(() => URL.revokeObjectURL(url), 60000);
  });
  $('#tab').querySelectorAll('[data-rm]').forEach(button => button.onclick = async () => {
    stop.docs = stop.docs.filter(item => item.id !== button.dataset.rm); await kvDelete('f:' + button.dataset.rm);
    await save(); renderStop(stop.id, 'docs');
  });
}
const FOOD = /^(restaurant|cafe|fast_food|bar|pub|ice_cream|food_court)$/;
const distance = (a,b,c,d) => { const R=6371000, rad=x=>x*Math.PI/180;
  const h=Math.sin(rad(c-a)/2)**2+Math.cos(rad(a))*Math.cos(rad(c))*Math.sin(rad(d-b)/2)**2;
  return 2*R*Math.asin(Math.sqrt(h)); };
async function fetchNearby(stop, radius) {
  const query = `[out:json][timeout:25];(nwr(around:${radius},${stop.lat},${stop.lon})[amenity~"restaurant|cafe|fast_food|bar|pub|ice_cream|food_court"][name];nwr(around:${radius},${stop.lat},${stop.lon})[amenity=toilets];nwr(around:${radius*2},${stop.lat},${stop.lon})[tourism~"viewpoint|artwork|gallery|museum|attraction"][name];nwr(around:${radius*2},${stop.lat},${stop.lon})[historic][name];nwr(around:${radius*2},${stop.lat},${stop.lon})[leisure~"park|garden"][name];nwr(around:${radius*2},${stop.lat},${stop.lon})[amenity~"marketplace|arts_centre"][name];);out center 150;`;
  const response = await fetch('https://overpass-api.de/api/interpreter', {method:'POST', body:'data='+encodeURIComponent(query)});
  if (!response.ok) throw new Error('Falha na busca de lugares');
  const data = await response.json(), result = {food:[], wc:[], gems:[], at:Date.now()};
  for (const element of data.elements) {
    const tags=element.tags||{}, lat=element.lat??element.center?.lat, lon=element.lon??element.center?.lon;
    if (lat == null || lon == null) continue;
    const item={name:tags.name||'Banheiro público',lat,lon,d:Math.round(distance(stop.lat,stop.lon,lat,lon)),kind:tags.amenity||tags.tourism||tags.historic||tags.leisure,hours:tags.opening_hours||'',fee:tags.fee||''};
    if (tags.amenity==='toilets') result.wc.push(item);
    else if (FOOD.test(tags.amenity||'')) result.food.push(item);
    else if (!tags.wikipedia&&!tags.wikidata) result.gems.push(item);
  }
  for (const key of ['food','wc','gems']) result[key].sort((a,b)=>a.d-b.d);
  result.food=result.food.slice(0,15); result.wc=result.wc.slice(0,8); result.gems=result.gems.slice(0,20);
  return result;
}
function tabNear(stop) {
  const box=$('#tab');
  stop.customPlaces ||= [];
  const categoryNames={interesting:'Fora do óbvio', food:'Alimentação', wc:'Banheiro', other:'Outro'};
  const safeLink=value=>{try{const url=new URL(value);return ['http:','https:'].includes(url.protocol)?url.href:'';}catch{return '';}};
  const renderCustom=()=>stop.customPlaces.map(place=>{
    const link=safeLink(place.link);
    return `<div class="card"><b>📌 ${esc(place.name)}</b> <small>· ${esc(categoryNames[place.category]||'Outro')}</small>${place.note?`<br><small>${esc(place.note)}</small>`:''}${link?`<br><a target="_blank" rel="noopener noreferrer" href="${esc(link)}">Abrir link ou mapa</a>`:''}<br><button class="small sec" data-custom-rm="${place.id}" aria-label="Excluir ${esc(place.name)}">Remover</button></div>`;
  }).join('')||'<p class="muted">Você ainda não adicionou lugares.</p>';
  const bindCustom=()=>{
    $('#addCustomPlace').onclick=async()=>{
      const name=$('#customPlaceName').value.trim();
      if(!name){$('#customPlaceMsg').textContent='Digite o nome do lugar.';return;}
      const rawLink=$('#customPlaceLink').value.trim(), link=rawLink?safeLink(rawLink):'';
      if(rawLink&&!link){$('#customPlaceMsg').textContent='O link deve começar com http:// ou https://.';return;}
      stop.customPlaces.push({id:uid(),name,category:$('#customPlaceCategory').value,note:$('#customPlaceNote').value.trim(),link});
      await save();tabNear(stop);
    };
    box.querySelectorAll('[data-custom-rm]').forEach(button=>button.onclick=async()=>{
      stop.customPlaces=stop.customPlaces.filter(place=>place.id!==button.dataset.customRm);
      await save();tabNear(stop);
    });
  };
  const show = nearby => {
    const list=(items,icon)=>items.map(item=>`<div class="card">${icon} <b>${esc(item.name)}</b> <small>(${esc(item.kind)})</small><br><small>${item.d} m · ${esc(item.hours)} ${item.fee==='yes'?'· pago':''}</small><br><a target="_blank" rel="noopener" href="https://www.google.com/maps/search/?api=1&query=${item.lat},${item.lon}">Abrir no mapa</a></div>`).join('')||'<p class="muted">Nada encontrado.</p>';
    box.innerHTML=`<div class="card"><h3>➕ Incluir lugar manualmente</h3><p class="muted">Adicione qualquer lugar à sua lista. O registro fica salvo e disponível offline neste aparelho.</p><label for="customPlaceName">Nome do lugar</label><input id="customPlaceName" maxlength="120" placeholder="Ex.: café escondido, feira local, mirante"><label for="customPlaceCategory">Categoria</label><select id="customPlaceCategory"><option value="interesting">Fora do óbvio</option><option value="food">Alimentação</option><option value="wc">Banheiro</option><option value="other">Outro</option></select><label for="customPlaceNote">Por que vale a visita? (opcional)</label><textarea id="customPlaceNote" maxlength="500" rows="2" placeholder="Anotação ou dica pessoal"></textarea><label for="customPlaceLink">Link de mapa ou avaliação (opcional)</label><input id="customPlaceLink" type="url" placeholder="https://..."><button id="addCustomPlace">Salvar lugar na minha lista</button><small id="customPlaceMsg" class="muted"></small></div><h3>Meus lugares (${stop.customPlaces.length})</h3>${renderCustom()}<hr><p class="muted">Lugares encontrados online · ${nearby?`Atualizado em ${new Date(nearby.at).toLocaleString('pt-BR')}`:'sem dados guardados'}</p><button id="ref" class="sec">${nearby?'Atualizar lugares próximos (internet)':'Buscar sugestões próximas (internet)'}</button><p id="nearbyStatus" class="muted"></p><h3>🌿 Fora do óbvio</h3>${nearby?list(nearby.gems,'✨'):'<p class="muted">Conecte-se à internet para buscar sugestões.</p>'}<h3>🍽️ Comer</h3>${nearby?list(nearby.food,'🍴'):'<p class="muted">Conecte-se à internet para buscar sugestões.</p>'}<h3>🚻 Banheiros</h3>${nearby?list(nearby.wc,'🚻'):'<p class="muted">Conecte-se à internet para buscar sugestões.</p>'}`;
    bindCustom();$('#ref').onclick=load;
  };
  const load=async()=>{const button=$('#ref');if(button){button.disabled=true;button.textContent='Buscando…';}try{stop.nearby=await fetchNearby(stop,800);await save();show(stop.nearby);}catch{if(button){button.disabled=false;button.textContent='Tentar buscar novamente';}const status=$('#nearbyStatus');if(status)status.textContent='Não foi possível buscar agora. Seus lugares salvos continuam disponíveis.';}};
  show(stop.nearby);
}
function tabTips(stop) {
  $('#tab').innerHTML=`<div class="card"><input id="tn" placeholder="Nome do lugar"><input id="tl" placeholder="Link do mapa ou avaliação (opcional)"><textarea id="tt" rows="2" placeholder="Por que vale a pena?"></textarea><button id="ta">Adicionar dica</button></div>
    ${stop.tips.map(tip=>`<div class="card">💡 <b>${esc(tip.name)}</b><br><small>${esc(tip.text)}</small><br>${/^https?:\/\//.test(tip.link)?`<a target="_blank" rel="noopener" href="${esc(tip.link)}">Abrir link</a>`:''}<button class="small sec" data-rm="${tip.id}">✕</button></div>`).join('')}`;
  $('#ta').onclick=async()=>{const name=$('#tn').value.trim();if(!name)return;stop.tips.push({id:uid(),name,link:$('#tl').value.trim(),text:$('#tt').value.trim()});await save();renderStop(stop.id,'tips');};
  $('#tab').querySelectorAll('[data-rm]').forEach(button=>button.onclick=async()=>{stop.tips=stop.tips.filter(tip=>tip.id!==button.dataset.rm);await save();renderStop(stop.id,'tips');});
}
if ('serviceWorker' in navigator) navigator.serviceWorker.register('./sw.js').catch(()=>{});
showLogin();
