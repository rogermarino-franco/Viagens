/* Meu Roteiro — PWA de itinerário com dados locais no aparelho. */
const $ = (selector, root = document) => root.querySelector(selector);
const app = $('#app');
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

// Configuração pública do Supabase. A publishable key pode ficar no navegador;
// a senha do banco e service_role nunca devem ser incluídas neste app.
const SUPABASE_URL = 'https://hkwqispdafpncvjjwjoh.supabase.co';
const SUPABASE_KEY = 'sb_publishable_MEQwY-z90SwyXZvZNwtYHw_TCGDUDIw';
let CLOUD = null, cloudUser = null, cloudBusy = false, localOnly = false, cloudStarting = false, syncCode = null;
let DB = {stops:[]};
let saveQueue = Promise.resolve();
function setSaveStatus(message, error = false) {
  const status = $('#saveStatus');
  if (!status) return;
  status.textContent = message;
  status.classList.toggle('save-error', error);
}
function save() {
  const snapshot = JSON.parse(JSON.stringify(DB));
  saveQueue = saveQueue.catch(() => {}).then(async () => {
    await kvSet('data-v5', snapshot);
    const check = await kvGet('data-v5');
    if (!check || !Array.isArray(check.stops) || check.stops.length !== snapshot.stops.length) {
      throw new Error('A gravação não foi confirmada');
    }
    setSaveStatus(cloudUser ? 'Salvo neste aparelho · sincronizando…' : 'Salvo neste aparelho');
    if (cloudUser) syncCloud().catch(error => {
      console.error('Falha ao sincronizar com a nuvem:', error);
      setSaveStatus('Salvo neste aparelho · sincronização pendente', true);
    });
  }).catch(error => {
    setSaveStatus('Erro ao salvar. Verifique o espaço disponível no aparelho.', true);
    console.error('Falha ao salvar dados do roteiro:', error);
    throw error;
  });
  return saveQueue;
}
function withTimeout(promise, ms, label) {
  return Promise.race([promise, new Promise((_, reject) => setTimeout(() => reject(new Error(label)), ms))]);
}
function loadSupabaseLibrary() {
  if (window.supabase?.createClient) return Promise.resolve(true);
  return new Promise(resolve => {
    const script = document.createElement('script');
    script.src = 'https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2';
    script.async = true;
    const timer = setTimeout(() => { script.remove(); resolve(false); }, 6000);
    script.onload = () => { clearTimeout(timer); resolve(Boolean(window.supabase?.createClient)); };
    script.onerror = () => { clearTimeout(timer); resolve(false); };
    document.head.appendChild(script);
  });
}
function generateSyncCode() {
  return Array.from(crypto.getRandomValues(new Uint8Array(32)), byte => byte.toString(16).padStart(2, '0')).join('');
}
function normalizeSyncCode(value) {
  const code = String(value || '').replace(/\s+/g, '').toLowerCase();
  return /^[a-f0-9]{64}$/.test(code) ? code : '';
}
async function sharedAccountEmail(code) {
  const input = new TextEncoder().encode('meu-roteiro-pairing-v1:' + code);
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', input));
  const id = Array.from(digest, byte => byte.toString(16).padStart(2, '0')).join('');
  return id + '@sync.meuroteiro.app';
}
async function authenticateSharedAccount(code, createIfMissing = false) {
  const email = await sharedAccountEmail(code);
  if (createIfMissing) {
    const created = await withTimeout(CLOUD.auth.signUp({email, password:code}), 15000, 'Tempo limite ao criar a conta de sincronização');
    if (!created.error) {
      if (created.data?.session?.user) return created.data.session.user;
      // Se a confirmação de e-mail estiver ativa, a sessão não é liberada; tentar entrar deixa o erro claro.
      const loginAfterSignup = await CLOUD.auth.signInWithPassword({email, password:code});
      if (!loginAfterSignup.error && loginAfterSignup.data?.user) return loginAfterSignup.data.user;
      throw loginAfterSignup.error || new Error('Supabase não liberou a sessão após criar a conta.');
    }
    if (!/already registered|user already exists|already been registered/i.test(String(created.error.message || ''))) throw created.error;
  }
  const result = await withTimeout(CLOUD.auth.signInWithPassword({email, password:code}), 15000, 'Tempo limite ao conectar a conta compartilhada');
  if (result.error) throw result.error;
  if (!result.data?.user) throw new Error('O Supabase não retornou uma conta autenticada.');
  return result.data.user;
}
async function startCloud() {
  if (cloudStarting || cloudUser) return;
  cloudStarting = true;
  try {
    const available = await loadSupabaseLibrary();
    if (!available) {
      localOnly = true;
      setSaveStatus(navigator.onLine ? 'Nuvem indisponível · dados locais preservados' : 'Offline · dados salvos neste aparelho');
      return;
    }
    CLOUD ||= window.supabase.createClient(SUPABASE_URL, SUPABASE_KEY, {auth:{persistSession:true,autoRefreshToken:true,detectSessionInUrl:true}});
    setSaveStatus('Conectando à nuvem automaticamente…');
    const result = await withTimeout(CLOUD.auth.getSession(), 8000, 'Tempo limite ao verificar a sessão');
    const session = result?.data?.session;
    if (!navigator.onLine) {
      if (session?.user && syncCode) { cloudUser = session.user; localOnly = false; }
      else { localOnly = true; setSaveStatus('Offline · dados salvos neste aparelho'); }
      return;
    }
    syncCode = normalizeSyncCode(await kvGet('sync-code-v1')) || null;
    let user;
    if (!syncCode) {
      // A versão anterior usava uma conta anônima diferente em cada aparelho.
      // Mantemos os dados locais e criamos uma identidade compartilhável para parear outros aparelhos.
      syncCode = generateSyncCode();
      await kvSet('sync-code-v1', syncCode);
      renderList();
      if (session?.user?.is_anonymous) {
        // Converte a sessão anônima já existente em conta compartilhada sem trocar o ID;
        // assim os dados de nuvem e anexos desta instalação antiga continuam acessíveis.
        const expectedEmail = await sharedAccountEmail(syncCode);
        const upgraded = await CLOUD.auth.updateUser({email:expectedEmail, password:syncCode});
        if (upgraded.error) throw upgraded.error;
        user = upgraded.data?.user;
        if (user?.email !== expectedEmail || user?.is_anonymous) throw new Error('Desative a confirmação de e-mail no Supabase para concluir o pareamento.');
      } else {
        if (session?.user) await CLOUD.auth.signOut({scope:'local'});
        user = await authenticateSharedAccount(syncCode, true);
      }
    } else {
      const email = await sharedAccountEmail(syncCode);
      if (session?.user?.email === email) user = session.user;
      else user = await authenticateSharedAccount(syncCode, true);
    }
    if (user) await activateCloud(user);
    else setSaveStatus('Conta compartilhada não foi autenticada.', true);
  } catch (error) {
    console.warn('Conexão compartilhada com a nuvem falhou; o app segue em modo local:', error);
    const detail = String(error?.message || '');
    if (/email not confirmed|confirmation|confirm your email/i.test(detail)) {
      setSaveStatus('Desative a confirmação de e-mail no Supabase para ativar a sincronização sem e-mail.', true);
    } else if (/invalid login credentials|user not found/i.test(detail)) {
      setSaveStatus('Não foi possível entrar na conta compartilhada. Confira o código de sincronização.', true);
    } else {
      setSaveStatus('Nuvem indisponível · dados locais preservados. Confira Email ativo no Supabase.', true);
    }
  } finally {
    cloudStarting = false;
  }
}
async function startApp() {
  setSaveStatus('Carregando dados…');
  // O pedido para manter os dados é opcional; nunca deve impedir a abertura do app.
  try { navigator.storage?.persist?.().catch(() => {}); } catch {}
  try {
    const [oldMeta, stored, storedSyncCode] = await withTimeout(Promise.all([kvGet('meta'), kvGet('data-v5'), kvGet('sync-code-v1')]), 10000, 'Tempo limite ao abrir o armazenamento local');
    syncCode = normalizeSyncCode(storedSyncCode) || null;
    DB = stored && Array.isArray(stored.stops) ? stored : {stops:[]};
    localOnly = true;
    renderList(Boolean(oldMeta && !stored));
    setSaveStatus(stored ? 'Dados locais carregados' : 'Pronto para salvar neste aparelho');
    // A conexão remota é iniciada em segundo plano e não bloqueia a tela nem o uso offline.
    startCloud();
  } catch (error) {
    console.error('Falha ao abrir o armazenamento local:', error);
    setSaveStatus('Não foi possível abrir os dados salvos.', true);
    app.innerHTML = '<div class="card"><h3>O armazenamento demorou para responder</h3><p>Seus dados não foram apagados. Atualize a página e tente novamente. Se continuar, abra o mesmo endereço no navegador em que criou o roteiro e não limpe os dados do site.</p><button onclick="location.reload()">Tentar novamente</button></div>';
  }
}
async function activateCloud(user) {
  if(!CLOUD || !user || (cloudUser?.id===user.id && cloudBusy)) return;
  cloudUser=user; localOnly=false; cloudBusy=true; setSaveStatus('Sincronizando roteiro…');
  try {
    const {data,error}=await CLOUD.from('trip_data').select('payload').eq('user_id',user.id).maybeSingle();
    if(error) throw error;
    const cloudStops=data?.payload?.stops||[];
    const merged=new Map(cloudStops.map(stop=>[stop.id,stop]));
    for(const stop of DB.stops) merged.set(stop.id,{...(merged.get(stop.id)||{}),...stop});
    DB.stops=[...merged.values()];
    await fetchCloudFiles();
    await kvSet('data-v5',JSON.parse(JSON.stringify(DB)));
    await syncCloud(true);
    renderList(); setSaveStatus('Sincronizado automaticamente na nuvem');
    return true;
  } catch(error) {
    console.error('Falha na sincronização inicial:',error);
    renderList(); setSaveStatus('Sem acesso à nuvem · dados locais preservados',true);
    return false;
  } finally { cloudBusy=false; }
}
async function fetchCloudFiles() {
  for(const stop of DB.stops){
    for(const doc of (stop.docs||[])) if(doc.storagePath && !await kvGet('f5:'+doc.id)){
      const {data,error}=await CLOUD.storage.from('trip-files').download(doc.storagePath); if(error) throw error;
      await kvSet('f5:'+doc.id,await data.arrayBuffer());
    }
    if(stop.photo?.storagePath && !await kvGet('p5:'+stop.id)){
      const {data,error}=await CLOUD.storage.from('trip-files').download(stop.photo.storagePath); if(error) throw error;
      await kvSet('p5:'+stop.id,await data.arrayBuffer());
    }
  }
}
let cloudSyncQueue=Promise.resolve();
function syncCloud(force=false) {
  if(!CLOUD||!cloudUser) return Promise.resolve();
  if(cloudBusy&&!force) return Promise.resolve();
  cloudSyncQueue=cloudSyncQueue.catch(()=>{}).then(()=>performCloudSync());
  return cloudSyncQueue;
}
async function performCloudSync() {
  if(!CLOUD||!cloudUser) return;
  const user=cloudUser;
  for(const stop of DB.stops){
    for(const doc of (stop.docs||[])){
      const bytes=await kvGet('f5:'+doc.id);
      if(bytes){const path=`${user.id}/${stop.id}/${doc.id}`;const {error}=await CLOUD.storage.from('trip-files').upload(path,new Blob([bytes],{type:doc.type||'application/octet-stream'}),{upsert:true,contentType:doc.type||'application/octet-stream'});if(error)throw error;doc.storagePath=path;}
    }
    if(stop.photo){const bytes=await kvGet('p5:'+stop.id);if(bytes){const path=`${user.id}/${stop.id}/photo`;const {error}=await CLOUD.storage.from('trip-files').upload(path,new Blob([bytes],{type:stop.photo.type||'image/jpeg'}),{upsert:true,contentType:stop.photo.type||'image/jpeg'});if(error)throw error;stop.photo.storagePath=path;}}
  }
  const payload=JSON.parse(JSON.stringify(DB));
  const {error}=await CLOUD.from('trip_data').upsert({user_id:user.id,payload,updated_at:new Date().toISOString()},{onConflict:'user_id'});
  if(error)throw error;
  await kvSet('data-v5',payload); setSaveStatus('Sincronizado automaticamente na nuvem');
}

function renderList(legacyDataFound = false) {
  app.classList.remove('wide');
  const header=document.querySelector('header');
  let account=$('#accountActions',header);
  if(!account){account=document.createElement('span');account.id='accountActions';account.style.cssText='display:flex;gap:6px;align-items:center';header.appendChild(account);}
  account.innerHTML=cloudUser?`<span class="muted">☁️ Sincronização automática</span><button id="cloudSyncNow" class="small sec">Sincronizar</button>`:`<span class="muted">☁️ Conexão automática</span>`;
  $('#cloudSyncNow')?.addEventListener('click',()=>syncCloud(true).catch(()=>setSaveStatus('Falha ao sincronizar · dados locais preservados',true)));
  const stops = [...DB.stops].sort((a,b) => (a.date || '').localeCompare(b.date || '') || (a.time || '').localeCompare(b.time || ''));
  const legacyNotice = legacyDataFound ? '<div class="card"><b>Aviso sobre a versão anterior</b><p class="muted">Os dados antigos continuam guardados neste navegador, mas eram criptografados. Esta versão sem senha não consegue mostrá-los automaticamente; eles não foram apagados.</p></div>' : '';
  const pairingCard = `<div class="card"><h3>🔗 Sincronizar entre aparelhos</h3><p class="muted">A conexão anônima anterior criava uma conta diferente em cada aparelho. Agora use um código de sincronização para entrar na mesma conta em todos os seus aparelhos. O código é secreto: quem o tiver poderá acessar seu roteiro.</p>${syncCode ? `<label for="pairCodeDisplay">Seu código de sincronização</label><div class="row"><input id="pairCodeDisplay" type="password" readonly value="${syncCode}" autocomplete="off"><button id="togglePairCode" class="small sec">Mostrar</button><button id="copyPairCode" class="small sec">Copiar</button></div><small class="muted">Guarde este código em local seguro. Digite-o uma vez nos outros aparelhos.</small>` : '<p class="muted">O código será criado automaticamente quando a nuvem conectar.</p>'}<label for="joinSyncCode">Já tem um código deste roteiro?</label><input id="joinSyncCode" autocomplete="off" autocapitalize="none" spellcheck="false" placeholder="Cole o código de 64 caracteres"><button id="joinSharedAccount" class="sec">Conectar este aparelho</button><small id="pairMsg" class="muted"></small></div>`;
  app.innerHTML = `${legacyNotice}${pairingCard}<div class="card"><h3>Nova parada</h3>
    <label for="name">Nome da parada</label><input id="name" placeholder="Ex.: Mercado de Pinheiros">
    <label for="location">Localização (endereço, bairro ou coordenadas)</label><input id="location" placeholder="Ex.: Rua Pedro Cristi, 89, São Paulo ou -23.56, -46.69">
    <label for="date">Data</label><input id="date" type="date">
    <label for="time">Horário</label><input id="time" type="time">
    <div class="row"><button id="add">Buscar local e adicionar</button><button id="addGps" class="sec">Usar minha posição</button></div><p class="muted" id="msg"></p></div>
    <h3>Roteiro</h3>${stops.map(s => `<div class="card"><b>${esc(s.title)}</b><br><small>${esc(s.date || 'sem data')}${s.time ? ` · ${esc(s.time)}` : ''}${s.location ? ` · 📍 ${esc(s.location)}` : ''} · 📎 ${(s.docs||[]).length} · 💡 ${(s.tips||[]).length}</small><br><button class="small" data-open="${s.id}">Abrir</button></div>`).join('') || '<p class="muted">Nenhuma parada ainda.</p>'}`;
  $('#togglePairCode')?.addEventListener('click', () => {
    const field = $('#pairCodeDisplay');
    const reveal = field.type === 'password'; field.type = reveal ? 'text' : 'password';
    $('#togglePairCode').textContent = reveal ? 'Ocultar' : 'Mostrar';
  });
  $('#copyPairCode')?.addEventListener('click', async () => {
    try { await navigator.clipboard.writeText(syncCode); $('#pairMsg').textContent = 'Código copiado. Guarde-o em local seguro.'; }
    catch { const field = $('#pairCodeDisplay'); field.type = 'text'; field.select(); $('#pairMsg').textContent = 'Selecione e copie o código. Guarde-o em local seguro.'; }
  });
  $('#joinSharedAccount')?.addEventListener('click', async () => {
    const code = normalizeSyncCode($('#joinSyncCode').value);
    const message = $('#pairMsg');
    if (!code) { message.textContent = 'Cole o código completo de 64 caracteres hexadecimais.'; return; }
    if (!CLOUD) { message.textContent = 'A conexão ainda não está disponível. Verifique a internet e tente novamente.'; return; }
    if (code === syncCode && cloudUser) { message.textContent = 'Este aparelho já está conectado a essa conta.'; return; }
    $('#joinSharedAccount').disabled = true; message.textContent = 'Conectando e sincronizando…';
    const previousCode = syncCode;
    let authenticated = false;
    try {
      syncCode = code; await kvSet('sync-code-v1', code);
      cloudUser = null;
      const user = await authenticateSharedAccount(code, false);
      authenticated = true;
      const synced = await activateCloud(user);
      if (!synced) throw new Error('Conta autenticada, mas o banco não confirmou a sincronização.');
      message.textContent = 'Aparelho conectado. O roteiro foi sincronizado.'; renderList();
    } catch (error) {
      console.error('Falha ao parear aparelho:', error);
      if (!authenticated) {
        syncCode = previousCode || null;
        if (previousCode) await kvSet('sync-code-v1', previousCode); else await kvDelete('sync-code-v1');
      }
      message.textContent = authenticated ? 'Conta conectada, mas a sincronização falhou. Confira as regras e tabelas do Supabase.' : 'Não foi possível conectar. Confira o código e se Email está ativo no Supabase.';
    } finally { $('#joinSharedAccount') && ($('#joinSharedAccount').disabled = false); }
  });
  $('#add').onclick = async () => {
    const title = $('#name').value.trim();
    const location = $('#location').value.trim() || title;
    if (!title) return ($('#msg').textContent = 'Digite o nome da parada.');
    if (!location) return ($('#msg').textContent = 'Digite a localização.');
    $('#msg').textContent = 'Localizando…';
    try {
      const point = await resolveLocation(location);
      if (!point) return ($('#msg').textContent = 'Localização não encontrada. Confira o endereço ou as coordenadas.');
      await addStop(title, $('#date').value, $('#time').value, location, point.lat, point.lon);
    } catch { $('#msg').textContent = 'Não foi possível localizar. Verifique a internet ou informe coordenadas no formato latitude, longitude.'; }
  };
  $('#addGps').onclick = () => navigator.geolocation.getCurrentPosition(
    position => {
      const lat = position.coords.latitude, lon = position.coords.longitude;
      const location = `${lat.toFixed(6)}, ${lon.toFixed(6)}`;
      addStop($('#name').value.trim() || 'Minha posição', $('#date').value, $('#time').value, location, lat, lon);
    },
    () => ($('#msg').textContent = 'Não consegui obter a localização.'));
  app.querySelectorAll('[data-open]').forEach(button => button.onclick = () => renderStop(button.dataset.open));
}
async function resolveLocation(location) {
  const text = String(location || '').trim();
  const coords = text.match(/^\s*(-?\d+(?:\.\d+)?)\s*[,;]\s*(-?\d+(?:\.\d+)?)\s*$/);
  if (coords) {
    const lat = Number(coords[1]), lon = Number(coords[2]);
    if (Number.isFinite(lat) && Number.isFinite(lon) && Math.abs(lat) <= 90 && Math.abs(lon) <= 180) return {lat, lon};
    return null;
  }
  const response = await fetch('https://nominatim.openstreetmap.org/search?format=jsonv2&limit=1&q=' + encodeURIComponent(text), {headers:{'Accept-Language':'pt-BR'}});
  if (!response.ok) throw new Error('Falha ao localizar endereço');
  const results = await response.json();
  if (!results.length) return null;
  return {lat:Number(results[0].lat), lon:Number(results[0].lon)};
}
async function addStop(title, date, time, location, lat, lon) {
  DB.stops.push({id:uid(), title, date, time, location, lat, lon, notes:'', docs:[], tips:[], nearby:null, customPlaces:[], photoSearchDone:false});
  await save(); renderList();
}

let activePhotoUrl = null;
function releasePhotoUrl() { if (activePhotoUrl) URL.revokeObjectURL(activePhotoUrl); activePhotoUrl = null; }
function googleMapCoordinates(stop) {
  const lat = Number(stop.lat), lon = Number(stop.lon);
  if (!Number.isFinite(lat) || !Number.isFinite(lon) || Math.abs(lat) > 90 || Math.abs(lon) > 180) return null;
  return `${lat.toFixed(7)},${lon.toFixed(7)}`;
}
function renderStop(id, tab = 'docs') {
  const stop = DB.stops.find(item => item.id === id); if (!stop) return renderList();
  releasePhotoUrl(); app.classList.add('wide');
  const coordinates = googleMapCoordinates(stop);
  // O campo de localização é o destino do mapa; coordenadas são a alternativa.
  const mapDestination = String(stop.location || coordinates || '').trim();
  const encodedDestination = encodeURIComponent(mapDestination);
  const mapUrl = mapDestination ? `https://maps.google.com/maps?output=embed&q=${encodedDestination}&z=17` : '';
  const directionsUrl = mapDestination ? `https://www.google.com/maps/dir/?api=1&destination=${encodedDestination}` : '';
  app.innerHTML = `<button class="small sec" id="back">← Voltar</button><div class="stop-layout"><section class="stop-main"><div class="card"><h3>${esc(stop.title)}</h3>
    <small>${esc(stop.date || 'Sem data')}${stop.time ? ` · ${esc(stop.time)}` : ''}</small>
    <label for="stopLocation">Localização usada no mapa</label><input id="stopLocation" value="${esc(stop.location || coordinates || '')}" placeholder="Endereço, bairro, ponto de referência ou latitude, longitude">
    <button class="small" id="saveLocation">Salvar localização e atualizar mapa</button><p id="locationStatus" class="muted"></p>
    <textarea id="notes" rows="3" placeholder="Notas">${esc(stop.notes)}</textarea>
    <button class="small" id="saveNotes">Salvar notas</button><button class="small sec" id="del" style="background:#a33">Excluir parada</button></div>
    <div class="row tabs"><button data-t="docs" class="${tab==='docs'?'on':''}">📎 Documentos</button><button data-t="near" class="${tab==='near'?'on':''}">📍 Perto daqui</button><button data-t="tips" class="${tab==='tips'?'on':''}">💡 Minhas dicas</button></div><div id="tab"></div></section>
    <aside class="stop-side"><div class="card"><h3>📷 Foto do local</h3><div id="photoArea"><p class="muted">Carregando foto…</p></div><button id="findPhoto" class="small sec">Buscar foto online</button><label for="photoFile">Ou escolha uma foto do aparelho</label><input id="photoFile" type="file" accept="image/*"><p id="photoStatus" class="muted">A busca usa imagens do Wikimedia Commons. Confira se a foto corresponde ao local.</p></div>
    <div class="card"><h3>🗺️ Mapa</h3><iframe title="Mapa do local informado para esta parada" src="${mapUrl}" loading="lazy" referrerpolicy="no-referrer-when-downgrade" allowfullscreen></iframe><p><small>Destino: ${esc(mapDestination || 'localização indisponível')}</small></p>${directionsUrl ? `<a target="_blank" rel="noopener noreferrer" href="${directionsUrl}">Traçar rota até este local no Google Maps</a>` : "<small>Informe uma localização válida para abrir o mapa.</small>"}</div></aside></div>`;
  $('#back').onclick = renderList;
  $('#saveNotes').onclick = async () => { stop.notes = $('#notes').value; await save(); };
  $('#saveLocation').onclick = async () => {
    const location = $('#stopLocation').value.trim(), status = $('#locationStatus');
    if (!location) { status.textContent = 'Informe a localização da parada.'; return; }
    status.textContent = 'Atualizando localização…';
    try {
      const point = await resolveLocation(location);
      if (!point) { status.textContent = 'Localização não encontrada. Revise o texto ou informe latitude, longitude.'; return; }
      stop.location = location; stop.lat = point.lat; stop.lon = point.lon;
      await save(); renderStop(id, tab);
    } catch { status.textContent = 'Não foi possível localizar. Verifique a conexão e tente novamente.'; }
  };
  $('#del').onclick = async () => {
    if (!confirm('Excluir esta parada e seus anexos?')) return;
    for (const doc of (stop.docs||[])) await kvDelete('f5:' + doc.id);
    await kvDelete('p5:' + stop.id);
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
    const record=await kvGet('p5:'+stop.id);
    if(!record) { area.innerHTML='<p class="muted">Ainda não há foto salva para este local.</p>'; return; }
    const blob=new Blob([record],{type:stop.photo?.type||'image/jpeg'});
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
    await kvSet('p5:'+stop.id,await blob.arrayBuffer());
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
      await kvSet('p5:'+stop.id,await file.arrayBuffer());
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
      const id = uid(); await kvSet('f5:' + id, await file.arrayBuffer());
      stop.docs.push({id, name:file.name, type:file.type});
    }
    await save(); renderStop(stop.id, 'docs');
  };
  $('#tab').querySelectorAll('[data-view]').forEach(button => button.onclick = async () => {
    const doc = stop.docs.find(item => item.id === button.dataset.view);
    const bytes = await kvGet('f5:' + doc.id);
    const url = URL.createObjectURL(new Blob([bytes], {type:doc.type || 'application/octet-stream'}));
    window.open(url, '_blank', 'noopener'); setTimeout(() => URL.revokeObjectURL(url), 60000);
  });
  $('#tab').querySelectorAll('[data-rm]').forEach(button => button.onclick = async () => {
    stop.docs = stop.docs.filter(item => item.id !== button.dataset.rm); await kvDelete('f5:' + button.dataset.rm);
    await save(); renderStop(stop.id, 'docs');
  });
}
const FOOD = /^(restaurant|cafe|fast_food|bar|pub|ice_cream|food_court)$/;
const distance = (a,b,c,d) => { const R=6371000, rad=x=>x*Math.PI/180;
  const h=Math.sin(rad(c-a)/2)**2+Math.cos(rad(a))*Math.cos(rad(c))*Math.sin(rad(d-b)/2)**2;
  return 2*R*Math.asin(Math.sqrt(h)); };
async function fetchNearby(stop, radius, center = {lat:stop.lat, lon:stop.lon}) {
  const {lat, lon} = center;
  const query = `[out:json][timeout:25];(nwr(around:${radius},${lat},${lon})[amenity~"restaurant|cafe|fast_food|bar|pub|ice_cream|food_court"][name];nwr(around:${radius},${lat},${lon})[amenity=toilets];nwr(around:${radius*2},${lat},${lon})[tourism~"viewpoint|artwork|gallery|museum|attraction"][name];nwr(around:${radius*2},${lat},${lon})[historic][name];nwr(around:${radius*2},${lat},${lon})[leisure~"park|garden"][name];nwr(around:${radius*2},${lat},${lon})[amenity~"marketplace|arts_centre"][name];);out center 150;`;
  const response = await fetch('https://overpass-api.de/api/interpreter', {method:'POST', body:'data='+encodeURIComponent(query)});
  if (!response.ok) throw new Error('Falha na busca de lugares');
  const data = await response.json(), result = {food:[], wc:[], gems:[], at:Date.now()};
  for (const element of data.elements) {
    const tags=element.tags||{}, lat=element.lat??element.center?.lat, lon=element.lon??element.center?.lon;
    if (lat == null || lon == null) continue;
    const item={name:tags.name||'Banheiro público',lat,lon,d:Math.round(distance(center.lat,center.lon,lat,lon)),kind:tags.amenity||tags.tourism||tags.historic||tags.leisure,hours:tags.opening_hours||'',fee:tags.fee||''};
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
    box.innerHTML=`<div class="card"><h3>➕ Incluir lugar manualmente</h3><p class="muted">Adicione qualquer lugar à sua lista. O registro fica salvo e disponível offline neste aparelho.</p><label for="customPlaceName">Nome do lugar</label><input id="customPlaceName" maxlength="120" placeholder="Ex.: café escondido, feira local, mirante"><label for="customPlaceCategory">Categoria</label><select id="customPlaceCategory"><option value="interesting">Fora do óbvio</option><option value="food">Alimentação</option><option value="wc">Banheiro</option><option value="other">Outro</option></select><label for="customPlaceNote">Por que vale a visita? (opcional)</label><textarea id="customPlaceNote" maxlength="500" rows="2" placeholder="Anotação ou dica pessoal"></textarea><label for="customPlaceLink">Link de mapa ou avaliação (opcional)</label><input id="customPlaceLink" type="url" placeholder="https://..."><button id="addCustomPlace">Salvar lugar na minha lista</button><small id="customPlaceMsg" class="muted"></small></div><h3>Meus lugares (${stop.customPlaces.length})</h3>${renderCustom()}<hr><p class="muted">Sugestões próximas de: <b>${esc(stop.location||`${stop.lat}, ${stop.lon}`)}</b><br>Lugares encontrados online · ${nearby?`Atualizado em ${new Date(nearby.at).toLocaleString('pt-BR')}`:'sem dados guardados'}</p><button id="ref" class="sec">${nearby?'Atualizar lugares próximos (internet)':'Buscar sugestões próximas (internet)'}</button><p id="nearbyStatus" class="muted"></p><h3>🌿 Fora do óbvio</h3>${nearby?list(nearby.gems,'✨'):'<p class="muted">Conecte-se à internet para buscar sugestões.</p>'}<h3>🍽️ Comer</h3>${nearby?list(nearby.food,'🍴'):'<p class="muted">Conecte-se à internet para buscar sugestões.</p>'}<h3>🚻 Banheiros</h3>${nearby?list(nearby.wc,'🚻'):'<p class="muted">Conecte-se à internet para buscar sugestões.</p>'}`;
    bindCustom();$('#ref').onclick=load;
  };
  const load=async()=>{
    const button=$('#ref'); if(button){button.disabled=true;button.textContent='Buscando…';}
    try {
      // Sempre geocodifica o campo Localização salvo no roteiro antes de sugerir lugares.
      const location=String(stop.location||'').trim();
      let center;
      if(location) center=await resolveLocation(location);
      else if(Number.isFinite(Number(stop.lat))&&Number.isFinite(Number(stop.lon))) center={lat:Number(stop.lat),lon:Number(stop.lon)};
      if(!center) throw new Error('Localização da parada não encontrada');
      stop.lat=center.lat; stop.lon=center.lon;
      stop.nearby=await fetchNearby(stop,800,center);
      await save(); show(stop.nearby);
    } catch {
      if(button){button.disabled=false;button.textContent='Tentar buscar novamente';}
      const status=$('#nearbyStatus');
      if(status) status.textContent=stop.location ? `Não foi possível buscar usando “${stop.location}”. Confira e salve a localização da parada, ou tente novamente com internet.` : 'Informe e salve a localização da parada para buscar sugestões próximas.';
    }
  };
  show(stop.nearby);
}
function tabTips(stop) {
  $('#tab').innerHTML=`<div class="card"><input id="tn" placeholder="Nome do lugar"><input id="tl" placeholder="Link do mapa ou avaliação (opcional)"><textarea id="tt" rows="2" placeholder="Por que vale a pena?"></textarea><button id="ta">Adicionar dica</button></div>
    ${stop.tips.map(tip=>`<div class="card">💡 <b>${esc(tip.name)}</b><br><small>${esc(tip.text)}</small><br>${/^https?:\/\//.test(tip.link)?`<a target="_blank" rel="noopener" href="${esc(tip.link)}">Abrir link</a>`:''}<button class="small sec" data-rm="${tip.id}">✕</button></div>`).join('')}`;
  $('#ta').onclick=async()=>{const name=$('#tn').value.trim();if(!name)return;stop.tips.push({id:uid(),name,link:$('#tl').value.trim(),text:$('#tt').value.trim()});await save();renderStop(stop.id,'tips');};
  $('#tab').querySelectorAll('[data-rm]').forEach(button=>button.onclick=async()=>{stop.tips=stop.tips.filter(tip=>tip.id!==button.dataset.rm);await save();renderStop(stop.id,'tips');});
}
if ('serviceWorker' in navigator) navigator.serviceWorker.register('./sw.js').catch(()=>{});
window.addEventListener('online', () => {
  if (cloudUser) syncCloud().catch(() => setSaveStatus('Sincronização pendente · tentando novamente', true));
  else startCloud();
});
startApp();
