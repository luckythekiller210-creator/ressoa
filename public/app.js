// Ressoa: interface (servidores, canais, DMs, perfis, presença, voz, transmissões, configurações).
(function () {
  const $ = s => document.querySelector(s);
  const el = (tag, props = {}, ...kids) => {
    const { dataset, style, ...rest } = props;
    const e = Object.assign(document.createElement(tag), rest);
    if (dataset) Object.assign(e.dataset, dataset);
    if (style) e.style.cssText = style;
    kids.flat().forEach(k => k != null && k !== '' && e.append(k));
    return e;
  };
  const esc = s => s.replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const readLS = (k, d) => { try { return JSON.parse(localStorage.getItem(k)) ?? d; } catch { return d; } };

  const state = {
    me: null,                 // id da conexão
    uid: null,                // id permanente do usuário
    meInfo: null,             // { hasPassword, settings } da conta
    servers: new Map(),       // id -> { id, name, icon, color, ownerUid, isDefault, inviteCode, channels, members }
    view: localStorage.getItem('ressoa.view') || 'home',   // 'home' ou id do servidor
    lastChannel: readLS('ressoa.lastChannel', {}),           // servidor -> último canal aberto
    channel: null,            // canal de texto ou DM aberto (null = página Pessoas)
    history: {}, online: [], directory: new Map(),
    unread: new Map(), typing: new Map(), config: { passwordRequired: false },
    stageHidden: false,
  };
  let ws;
  const send = m => ws && ws.readyState === 1 && ws.send(JSON.stringify(m));

  // ---------------- Helpers ----------------
  const profile = uid => state.directory.get(uid) || { uid, name: 'Desconhecido', color: '#777777', avatar: null };
  const isDM = key => typeof key === 'string' && key.startsWith('dm:');
  const dmKey = otherUid => 'dm:' + [state.uid, otherUid].sort().join(':');
  const dmOther = key => key.slice(3).split(':').find(u => u !== state.uid) || state.uid;
  const isOnline = uid => state.online.some(u => u.uid === uid);
  const uidOfConn = id => state.online.find(u => u.id === id)?.uid;
  function findChannel(id) {
    for (const sv of state.servers.values()) { const ch = sv.channels.find(c => c.id === id); if (ch) return { ch, sv }; }
    return null;
  }
  const channelLabel = key => isDM(key) ? profile(dmOther(key)).name : (findChannel(key)?.ch.name || key || '');
  const currentServer = () => state.view === 'home' ? null : state.servers.get(state.view);
  const iOwn = sv => sv && sv.ownerUid === state.uid;
  const roomLabel = room => isDM(room) ? `Chamada com ${channelLabel(room)}` : (() => { const f = findChannel(room); return f ? `${f.ch.name} · ${f.sv.name}` : ''; })();

  let toastTimer = null;
  function toast(text, onClick) {
    const t = $('#toast');
    t.textContent = text;
    t.classList.remove('hidden');
    t.onclick = () => { t.classList.add('hidden'); onClick?.(); };
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => t.classList.add('hidden'), 6000);
  }

  // ---------------- Voz ----------------
  let pendingFocus = null; // uid cuja transmissão queremos abrir assim que chegar
  const voice = new Voice({
    send,
    onRemoteVideo: (id, stream) => {
      addTile(id, stream);
      const uid = uidOfConn(id);
      if (pendingFocus && pendingFocus === uid) { pendingFocus = null; showStage(id); }
      else if (state.stageHidden) toast(`${profile(uid).name} começou a transmitir. Clique para ver.`, () => showStage(id));
    },
    onRemoteVideoGone: (id, streamId) => removeTile(id, streamId),
    onSpeaking: (id, on) => {
      const uid = id === state.me ? state.uid : uidOfConn(id);
      if (!uid) return;
      document.querySelectorAll(`.voice-members [data-uid="${uid}"]`).forEach(n => n.classList.toggle('speaking', on));
      if (uid === state.uid) $('#me-avatar')?.classList.toggle('speaking', on);
    },
    onLocalScreenEnded: () => { removeTile(state.me, 'local'); updateVoiceUI(); send({ type: 'voice-state', sharing: false }); },
  });
  voice.uidOf = uidOfConn;

  // ---------------- API exposta aos mods ----------------
  Ressoa.app = {
    sendMessage: text => state.channel && send({ type: 'chat', channel: state.channel, text }),
    systemMessage: text => appendMessage({ system: true, text, ts: Date.now(), author: 'Ressoa' }),
    getUser: () => ({ id: state.uid, uid: state.uid, ...(state.directory.get(state.uid) || {}) }),
    getChannel: () => state.channel,
    getServer: () => currentServer(),
    openDM: uid => openDM(uid),
    toast,
    voice,
  };

  // ---------------- Avatares (letra, foto ou GIF) ----------------
  function avatar(uid, extraClass = '') {
    const p = profile(uid);
    const a = el('div', { className: 'avatar ' + extraClass, dataset: { uid } });
    a.style.background = p.color || 'var(--accent)';
    if (p.avatar) a.append(el('img', { src: p.avatar, alt: '', loading: 'lazy', draggable: false }));
    else a.textContent = (p.name || '?').trim()[0]?.toUpperCase() || '?';
    return a;
  }
  const initials = name => name.split(/\s+/).filter(Boolean).slice(0, 2).map(w => w[0].toUpperCase()).join('') || '?';

  // ---------------- Formatação das mensagens ----------------
  function format(text) {
    let h = esc(text);
    h = h.replace(/`([^`\n]+)`/g, '<code>$1</code>');
    h = h.replace(/\*\*([^*\n]+)\*\*/g, '<b>$1</b>');
    h = h.replace(/(^|[^*])\*([^*\n]+)\*/g, '$1<i>$2</i>');
    h = h.replace(/\bhttps?:\/\/[^\s<]+/g, u => `<a href="${u}" target="_blank" rel="noopener noreferrer">${u}</a>`);
    return h;
  }

  // ---------------- Menus suspensos ----------------
  function openMenu(anchor, items) {
    closeMenu();
    const m = el('div', { className: 'menu', id: 'menu' }, items.filter(Boolean).map(it =>
      el('button', { type: 'button', textContent: it.label, className: it.danger ? 'danger-item' : '', onclick: () => { closeMenu(); it.onClick(); } })));
    document.body.append(m);
    const r = anchor.getBoundingClientRect();
    m.style.left = Math.min(r.left, innerWidth - m.offsetWidth - 8) + 'px';
    m.style.top = Math.min(r.bottom + 4, innerHeight - m.offsetHeight - 8) + 'px';
  }
  const closeMenu = () => $('#menu')?.remove();
  document.addEventListener('mousedown', e => { if (!e.target.closest('#menu')) closeMenu(); });

  // ---------------- Formulários em janela (substituem prompt/confirm) ----------------
  function openForm({ title, text, fields = [], submit = 'Salvar', danger = false, onSubmit, extra }) {
    const modal = el('div', { className: 'modal' });
    const inputs = {};
    const err = el('p', { className: 'error hidden' });
    const form = el('form', { className: 'card form-card' },
      el('h1', { textContent: title }),
      text ? el('p', { className: 'muted', style: 'margin:0', textContent: text }) : '',
      fields.map(f => {
        const input = f.type === 'select'
          ? el('select', {}, f.options.map(o => el('option', { value: o.value, textContent: o.label })))
          : el('input', { type: f.type || 'text', value: f.value || '', maxLength: f.max || 100, placeholder: f.placeholder || '', required: !!f.required, readOnly: !!f.readOnly });
        if (f.type === 'select' && f.value) input.value = f.value;
        inputs[f.name] = input;
        return el('label', {}, f.label, input);
      }),
      extra || '',
      err,
      el('div', { className: 'row' },
        el('button', { type: 'button', className: 'secondary', textContent: 'Cancelar', onclick: () => modal.remove() }),
        submit ? el('button', { type: 'submit', className: danger ? 'danger' : '', textContent: submit }) : ''));
    form.onsubmit = async e => {
      e.preventDefault();
      const values = Object.fromEntries(Object.entries(inputs).map(([k, i]) => [k, i.value.trim()]));
      try { const keep = await onSubmit?.(values); if (keep !== true) modal.remove(); }
      catch (ex) { err.textContent = ex.message; err.classList.remove('hidden'); }
    };
    modal.onmousedown = e => { if (e.target === modal) modal.remove(); };
    modal.append(form);
    document.body.append(modal);
    setTimeout(() => form.querySelector('input:not([readonly])')?.focus(), 30);
    return modal;
  }

  // ---------------- Trilho (Início + servidores) ----------------
  function serverUnread(sv) { return sv.channels.reduce((n, c) => n + (state.unread.get(c.id) || 0), 0); }
  function dmUnread() { let n = 0; for (const [k, v] of state.unread) if (isDM(k)) n += v; return n; }

  function renderRail() {
    const rail = $('#rail');
    rail.innerHTML = '';
    const item = (opts, inner) => {
      const it = el('div', { className: 'rail-item' + (opts.active ? ' active' : '') + (opts.add ? ' add' : ''), title: opts.title }, el('div', { className: 'ri-inner' }, inner));
      if (opts.active || opts.dot) it.prepend(el('span', { className: 'ri-dot' }));
      if (opts.badge) it.append(el('span', { className: 'ri-badge', textContent: opts.badge > 99 ? '99+' : opts.badge }));
      if (opts.color) it.querySelector('.ri-inner').style.background = opts.color;
      it.onclick = opts.onClick;
      return it;
    };
    rail.append(item({ title: 'Início: mensagens diretas', active: state.view === 'home', badge: dmUnread(), onClick: () => setView('home') },
      el('img', { src: '/icon.svg', alt: 'Início', draggable: false })));
    rail.append(el('div', { className: 'rail-sep' }));
    for (const sv of state.servers.values()) {
      const unread = serverUnread(sv);
      rail.append(item({ title: sv.name, active: state.view === sv.id, dot: unread > 0, color: sv.icon ? null : sv.color, onClick: () => setView(sv.id) },
        sv.icon ? el('img', { src: sv.icon, alt: '', draggable: false }) : el('span', { textContent: initials(sv.name) })));
    }
    rail.append(item({ title: 'Criar ou entrar em um servidor', add: true, onClick: openAddServer }, '＋'));
  }

  function setView(view) {
    if (view !== 'home' && !state.servers.has(view)) view = 'home';
    state.view = view;
    localStorage.setItem('ressoa.view', view);
    if (view === 'home') {
      const last = state.lastChannel.home;
      selectChannel(last && isDM(last) && state.history[last] ? last : null);
    } else {
      const sv = state.servers.get(view);
      const last = state.lastChannel[view];
      const texts = sv.channels.filter(c => c.type === 'text');
      selectChannel(texts.some(c => c.id === last) ? last : texts[0]?.id || null);
    }
  }

  // ---------------- Barra lateral ----------------
  function unreadBadge(key) {
    const n = state.unread.get(key);
    return n ? el('span', { className: 'count', textContent: n > 99 ? '99+' : n }) : '';
  }

  function renderSidebar() {
    const sv = currentServer();
    const head = $('#side-head');
    head.innerHTML = '';
    head.className = 'side-head' + (sv ? ' clickable' : '');
    document.querySelector('.sidebar').classList.toggle('is-owner', iOwn(sv));
    $('#server-nav').classList.toggle('hidden', !sv);
    $('#home-nav').classList.toggle('hidden', !!sv);
    if (sv) {
      head.append(el('span', { className: 'sh-name', textContent: sv.name }), el('span', { textContent: '▾' }));
      head.onclick = () => openServerMenu(sv, head);
      renderServerChannels(sv);
    } else {
      head.append(el('span', { className: 'sh-name', textContent: 'Mensagens diretas' }));
      head.onclick = null;
      renderDMList();
    }
  }

  function renderServerChannels(sv) {
    const tl = $('#text-channels'), vl = $('#voice-channels');
    tl.innerHTML = ''; vl.innerHTML = '';
    for (const c of sv.channels) {
      const edit = iOwn(sv) ? el('button', { className: 'ch-edit', textContent: '⚙', title: 'Editar canal', onclick: e => { e.stopPropagation(); openChannelMenu(sv, c, e.currentTarget); } }) : '';
      if (c.type === 'text') {
        const li = el('li', { className: 'channel' + (c.id === state.channel ? ' active' : '') + (state.unread.has(c.id) ? ' unread' : '') },
          el('span', { className: 'ico', textContent: '#' }), el('span', { textContent: c.name }), unreadBadge(c.id), edit);
        li.onclick = () => selectChannel(c.id);
        tl.append(li);
      } else {
        const live = state.online.some(u => u.voice === c.id && u.sharing);
        const li = el('li', { className: 'channel' + (voice.channel === c.id ? ' active' : '') },
          el('span', { className: 'ico', textContent: '🔊' }), el('span', { textContent: c.name }),
          live ? el('span', { className: 'badge live', textContent: 'AO VIVO' }) : '', edit);
        li.onclick = () => clickVoiceChannel(c.id);
        vl.append(li, voiceMembers(c.id));
      }
    }
  }

  function renderDMList() {
    const dl = $('#dm-list');
    dl.innerHTML = '';
    $('#people-link').classList.toggle('active', state.view === 'home' && !state.channel);
    const dms = Object.keys(state.history).filter(isDM)
      .filter(k => state.history[k].length || k === state.channel)
      .sort((a, b) => (state.history[b].at(-1)?.ts || 0) - (state.history[a].at(-1)?.ts || 0));
    if (!dms.length) dl.append(el('li', { className: 'muted', style: 'font-size:12px;padding:4px 10px', textContent: 'Nenhuma conversa ainda. Abra "Pessoas" ou clique em alguém para mandar mensagem.' }));
    for (const k of dms) {
      const other = dmOther(k);
      const li = el('li', { className: 'channel' + (k === state.channel ? ' active' : '') + (state.unread.has(k) ? ' unread' : '') },
        avatar(other), el('span', { textContent: profile(other).name }),
        state.unread.has(k) ? unreadBadge(k) : (isOnline(other) ? el('span', { className: 'online-dot', title: 'online' }) : ''));
      li.onclick = () => selectChannel(k);
      dl.append(li);
      if (state.online.some(u => u.voice === k)) dl.append(voiceMembers(k));
    }
  }
  $('#people-link').onclick = () => selectChannel(null);

  function voiceMembers(room) {
    const seen = new Set();
    const inRoom = state.online.filter(u => u.voice === room && !seen.has(u.uid) && seen.add(u.uid));
    return el('ul', { className: 'voice-members' }, inRoom.map(u => {
      const item = el('li', { dataset: { uid: u.uid } }, avatar(u.uid), el('span', { textContent: profile(u.uid).name }));
      if (u.sharing) {
        const live = el('span', { className: 'badge live', textContent: 'AO VIVO', title: 'Ver transmissão' });
        live.onclick = e => { e.stopPropagation(); watchStream(u.uid, room); };
        item.append(live);
      }
      if (u.deafened) item.append(el('span', { textContent: '🔇' }));
      else if (u.muted) item.append(el('span', { textContent: '🚫🎙️' }));
      item.onclick = e => { e.stopPropagation(); u.sharing && u.uid !== state.uid ? watchStream(u.uid, room) : openUserCard(u.uid, item); };
      item.oncontextmenu = e => { e.preventDefault(); openUserCard(u.uid, item); };
      return item;
    }));
  }

  function renderAll() { renderRail(); renderSidebar(); renderMembers(); }

  // ---------------- Menus de servidor e canal ----------------
  function openServerMenu(sv, anchor) {
    openMenu(anchor, [
      { label: '👋 Convidar pessoas', onClick: () => showInvite(sv) },
      iOwn(sv) && { label: '＃ Criar canal', onClick: () => createChannel(sv, 'text') },
      iOwn(sv) && { label: '⚙️ Configurações do servidor', onClick: () => openServerSettings(sv) },
      !iOwn(sv) && !sv.isDefault && { label: '🚪 Sair do servidor', danger: true, onClick: () => openForm({ title: `Sair de ${sv.name}?`, text: 'Você pode voltar depois com um convite.', submit: 'Sair', danger: true, onSubmit: () => send({ type: 'server-leave', serverId: sv.id }) }) },
    ]);
  }
  function openChannelMenu(sv, c, anchor) {
    openMenu(anchor, [
      { label: '✏️ Renomear', onClick: () => openForm({ title: 'Renomear canal', fields: [{ name: 'name', label: 'Nome', value: c.name, max: 32, required: true }], onSubmit: v => send({ type: 'channel-rename', channelId: c.id, name: v.name }) }) },
      { label: '🗑️ Apagar canal', danger: true, onClick: () => openForm({ title: `Apagar ${c.type === 'text' ? '#' : ''}${c.name}?`, text: c.type === 'text' ? 'Todas as mensagens desse canal serão apagadas para sempre.' : 'Quem estiver na sala será desconectado.', submit: 'Apagar', danger: true, onSubmit: () => send({ type: 'channel-delete', channelId: c.id }) }) },
    ]);
  }
  document.querySelectorAll('.add-ch').forEach(b => b.onclick = e => { e.stopPropagation(); const sv = currentServer(); if (sv) createChannel(sv, b.dataset.type); });
  function createChannel(sv, type) {
    openForm({
      title: 'Criar canal', submit: 'Criar',
      fields: [
        { name: 'type', label: 'Tipo', type: 'select', value: type, options: [{ value: 'text', label: '# Texto' }, { value: 'voice', label: '🔊 Voz' }] },
        { name: 'name', label: 'Nome', max: 32, required: true, placeholder: 'ex.: memes' },
      ],
      onSubmit: v => send({ type: 'channel-create', serverId: sv.id, name: v.name, channelType: v.type }),
    });
  }
  function inviteLink(sv) { return sv.inviteCode; }
  function showInvite(sv) {
    const code = inviteLink(sv);
    const copyBtn = el('button', { type: 'button', textContent: 'Copiar código', onclick: async () => {
      if (window.ressoaDesktop?.copy) await window.ressoaDesktop.copy(code); else await navigator.clipboard.writeText(code).catch(() => {});
      copyBtn.textContent = 'Copiado ✓';
    } });
    openForm({
      title: `Convidar para ${sv.name}`, submit: null,
      text: 'Mande este código para a pessoa. Ela entra no Ressoa, clica no ＋ do lado esquerdo e em "Entrar com convite".',
      extra: el('div', {}, el('p', { className: 'invite-code', textContent: code }), copyBtn,
        el('p', { className: 'muted', style: 'font-size:12px', textContent: 'Quem ainda não está no seu Ressoa precisa do link do servidor (botão 🌐) para criar a conta primeiro.' })),
    });
  }
  function openServerSettings(sv) {
    const iconInput = el('input', { type: 'file', accept: 'image/png,image/jpeg,image/gif,image/webp', hidden: true });
    iconInput.onchange = async () => {
      const f = iconInput.files[0]; if (!f) return;
      const r = await fetch('/api/server-icon', { method: 'POST', body: f, headers: { ...authHeaders(), 'X-Ressoa-Server': sv.id } });
      const d = await r.json().catch(() => ({}));
      if (!r.ok) toast('Erro: ' + (d.error || r.statusText)); else toast('Ícone atualizado ✓');
    };
    const others = sv.members.filter(u => u !== state.uid);
    const extra = el('div', { style: 'display:flex;flex-direction:column;gap:8px' },
      el('label', { className: 'file-btn' }, 'Trocar ícone (imagem ou GIF)…', iconInput),
      sv.icon ? el('button', { type: 'button', className: 'secondary', textContent: 'Remover ícone', onclick: () => send({ type: 'server-update', serverId: sv.id, icon: null }) }) : '',
      el('button', { type: 'button', className: 'secondary', textContent: '🔄 Gerar novo código de convite', onclick: () => { send({ type: 'server-update', serverId: sv.id, regenerateInvite: true }); toast('Novo código gerado. O antigo não funciona mais.'); } }),
      others.length ? el('button', { type: 'button', className: 'secondary', textContent: '👑 Passar a posse do servidor', onclick: () => {
        openForm({ title: 'Passar a posse', text: 'A outra pessoa vira dona e você perde as permissões de dono.', submit: 'Passar', danger: true,
          fields: [{ name: 'uid', label: 'Novo dono', type: 'select', options: others.map(u => ({ value: u, label: profile(u).name })) }],
          onSubmit: v => send({ type: 'server-update', serverId: sv.id, newOwner: v.uid }) });
      } }) : '',
      !sv.isDefault ? el('button', { type: 'button', className: 'danger', textContent: '🗑️ Apagar servidor', onclick: () => {
        openForm({ title: `Apagar ${sv.name}?`, text: 'Todos os canais e mensagens serão apagados para sempre. Digite o nome do servidor para confirmar.', submit: 'Apagar para sempre', danger: true,
          fields: [{ name: 'name', label: 'Nome do servidor', required: true }],
          onSubmit: v => { if (v.name !== sv.name) throw new Error('O nome não confere.'); send({ type: 'server-delete', serverId: sv.id }); } });
      } }) : '');
    openForm({
      title: 'Configurações do servidor',
      fields: [{ name: 'name', label: 'Nome', value: sv.name, max: 40, required: true }, { name: 'color', label: 'Cor do ícone', type: 'color', value: sv.color }],
      extra,
      onSubmit: v => send({ type: 'server-update', serverId: sv.id, name: v.name, color: v.color }),
    });
  }
  function openAddServer() {
    const modal = openForm({
      title: 'Adicionar um servidor', submit: null,
      extra: el('div', { className: 'choice-grid' },
        el('button', { type: 'button', onclick: () => { modal.remove(); openForm({
          title: 'Criar servidor', submit: 'Criar',
          text: 'Um espaço seu, com canais de texto e voz. Depois é só convidar a galera.',
          fields: [{ name: 'name', label: 'Nome do servidor', max: 40, required: true, value: `Servidor de ${profile(state.uid).name}` }, { name: 'color', label: 'Cor', type: 'color', value: profile(state.uid).color || '#7c5cff' }],
          onSubmit: v => { pendingOpenServer = 'new'; send({ type: 'server-create', name: v.name, color: v.color }); },
        }); } }, el('span', { textContent: '✨' }), 'Criar meu servidor'),
        el('button', { type: 'button', onclick: () => { modal.remove(); openForm({
          title: 'Entrar com convite', submit: 'Entrar',
          fields: [{ name: 'code', label: 'Código do convite', required: true, placeholder: 'ex.: aB3dE9xk' }],
          onSubmit: v => { pendingOpenServer = 'join'; send({ type: 'server-join', code: v.code }); },
        }); } }, el('span', { textContent: '📨' }), 'Entrar com convite')),
    });
  }
  let pendingOpenServer = null;

  // ---------------- Seleção de canal ----------------
  function selectChannel(id) {
    state.channel = id;
    if (id) {
      if (state.unread.has(id)) send({ type: 'read', channel: id });
      state.unread.delete(id);
      if (isDM(id)) state.history[id] ||= [];
      state.lastChannel[isDM(id) ? 'home' : (findChannel(id)?.sv.id || 'home')] = id;
    } else if (state.view === 'home') state.lastChannel.home = null;
    localStorage.setItem('ressoa.lastChannel', JSON.stringify(state.lastChannel));
    const dm = isDM(id);
    const people = !id;
    $('#people').classList.toggle('hidden', !people);
    $('#messages').classList.toggle('hidden', people);
    $('#composer').classList.toggle('hidden', people);
    $('#typing').classList.toggle('hidden', people);
    $('#channel-icon').textContent = people ? '👥' : dm ? '@' : '#';
    $('#channel-title').textContent = people ? 'Pessoas' : channelLabel(id);
    $('#input').placeholder = dm ? `Mensagem para @${channelLabel(id)}` : `Conversar em #${channelLabel(id)}`;
    $('#btn-call').classList.toggle('hidden', !dm || dmOther(id) === state.uid);
    $('#btn-call').textContent = voice.channel === id ? '📞 Na chamada' : '📞 Ligar';
    renderAll();
    if (people) renderPeople(); else { renderMessages(); renderTyping(); setTimeout(() => $('#input').focus(), 0); }
    updateTitle();
    Ressoa.emit('channel', id);
  }

  function openDM(uid) {
    if (state.view !== 'home') { state.view = 'home'; localStorage.setItem('ressoa.view', 'home'); }
    selectChannel(dmKey(uid));
  }

  function updateTitle() {
    const total = [...state.unread.values()].reduce((a, b) => a + b, 0);
    document.title = (total ? `(${total}) ` : '') + 'Ressoa';
    window.ressoaDesktop?.setUnread?.(total);
  }

  // ---------------- Pessoas (Início) ----------------
  function knownPeople() {
    const ids = new Set();
    for (const sv of state.servers.values()) sv.members.forEach(u => ids.add(u));
    for (const k of Object.keys(state.history)) if (isDM(k)) ids.add(dmOther(k));
    ids.delete(state.uid);
    return [...ids].map(profile).sort((a, b) => (isOnline(b.uid) - isOnline(a.uid)) || a.name.localeCompare(b.name));
  }
  let peopleFilter = '';
  function renderPeople() {
    const box = $('#people');
    box.innerHTML = '';
    const search = el('input', { placeholder: 'Procurar pessoas…', value: peopleFilter });
    search.oninput = () => { peopleFilter = search.value; renderPeopleList(list); };
    const list = el('div');
    box.append(el('h2', { textContent: 'Pessoas dos seus servidores' }), search, list);
    renderPeopleList(list);
    search.focus();
  }
  function renderPeopleList(list) {
    list.innerHTML = '';
    const q = peopleFilter.toLowerCase();
    const people = knownPeople().filter(p => !q || p.name.toLowerCase().includes(q) || (p.username || '').toLowerCase().includes(q));
    if (!people.length) list.append(el('p', { className: 'muted', textContent: q ? 'Ninguém encontrado.' : 'Ainda não tem ninguém aqui. Convide amigos para um servidor!' }));
    for (const p of people) {
      const on = isOnline(p.uid);
      const row = el('div', { className: 'person' }, avatar(p.uid),
        el('div', { className: 'p-info' }, el('b', { textContent: p.name }),
          el('small', {}, el('span', { className: 'status-dot' + (on ? ' on' : '') }), (on ? 'Online' : 'Offline') + (p.username ? ` · @${p.username}` : ''))),
        el('button', { type: 'button', textContent: 'Mensagem', onclick: () => openDM(p.uid) }));
      row.querySelector('.avatar').onclick = e => openUserCard(p.uid, e.currentTarget);
      list.append(row);
    }
  }

  // ---------------- Mensagens ----------------
  let lastRendered = null;
  function renderMessages() {
    const box = $('#messages');
    box.innerHTML = '';
    lastRendered = null;
    const list = state.history[state.channel] || [];
    if (!list.length) box.append(el('div', { className: 'empty', textContent: isDM(state.channel) ? `Começo da sua conversa com ${channelLabel(state.channel)}. 👋` : 'Nenhuma mensagem ainda. Diga oi! 👋' }));
    list.forEach(m => appendMessage(m, false));
    box.scrollTop = box.scrollHeight;
  }

  // carrega mensagens mais antigas ao rolar até o topo
  const loadingOlder = new Set(), noMore = new Set();
  $('#messages').addEventListener('scroll', () => {
    const box = $('#messages'), ch = state.channel, list = state.history[ch] || [];
    if (!ch || box.scrollTop > 40 || !list.length || loadingOlder.has(ch) || noMore.has(ch)) return;
    loadingOlder.add(ch);
    send({ type: 'history', channel: ch, before: list[0].ts });
  });
  function prependHistory(ch, older) {
    loadingOlder.delete(ch);
    if (!older.length) { noMore.add(ch); return; }
    const known = new Set((state.history[ch] || []).map(m => m.id));
    state.history[ch] = [...older.filter(m => !known.has(m.id)), ...(state.history[ch] || [])];
    if (ch !== state.channel) return;
    const box = $('#messages');
    const fromBottom = box.scrollHeight - box.scrollTop;
    renderMessages();
    box.scrollTop = box.scrollHeight - fromBottom;
  }

  function appendMessage(m, scroll = true) {
    const box = $('#messages');
    box.querySelector('.empty')?.remove();
    const nearBottom = box.scrollHeight - box.scrollTop - box.clientHeight < 120;
    const grouped = !m.system && lastRendered && lastRendered.authorUid === m.authorUid && m.ts - lastRendered.ts < 5 * 60e3;
    const date = new Date(m.ts);
    const sameDay = date.toDateString() === new Date().toDateString();
    const time = (sameDay ? '' : date.toLocaleDateString('pt-BR') + ' ') + date.toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' });
    const p = m.system ? null : profile(m.authorUid);
    const text = el('div', { className: 'msg-text' });
    text.innerHTML = m.system ? esc(m.text) : Ressoa.transformMessage(format(m.text), m);
    let av;
    if (m.system) { av = el('div', { className: 'avatar', textContent: 'R' }); av.style.background = 'var(--accent-2)'; }
    else av = avatar(m.authorUid);
    const author = el('span', { className: 'msg-author', textContent: p?.name || m.author, dataset: m.system ? {} : { uid: m.authorUid } });
    if (p?.color) author.style.color = p.color;
    const row = el('div', { className: 'msg' + (grouped ? ' grouped' : '') + (m.system ? ' system' : ''), title: grouped ? time : '' }, av,
      el('div', { className: 'msg-body' },
        grouped ? '' : el('div', { className: 'msg-head' }, author, el('span', { className: 'msg-time', textContent: time })),
        text));
    box.append(row);
    if (!m.system) lastRendered = m;
    Ressoa.emit('message-rendered', m, row);
    if (scroll && (nearBottom || m.authorUid === state.uid)) box.scrollTop = box.scrollHeight;
  }
  // clicar na foto ou no nome de alguém numa mensagem abre o cartão de perfil
  $('#messages').addEventListener('click', e => {
    const a = e.target.closest('.msg .avatar[data-uid], .msg-author[data-uid]');
    if (a) { e.stopPropagation(); openUserCard(a.dataset.uid, a); }
  });

  // ---------------- Digitando… ----------------
  function renderTyping() {
    const now = Date.now();
    const names = [...state.typing.values()].filter(t => t.channel === state.channel && now - t.at < 3000).map(t => profile(t.uid).name);
    $('#typing').textContent = names.length ? `${names.join(', ')} ${names.length > 1 ? 'estão' : 'está'} digitando…` : '';
  }
  setInterval(renderTyping, 1000);

  // ---------------- Membros ----------------
  function renderMembers() {
    const ul = $('#member-list');
    ul.innerHTML = '';
    const sv = currentServer();
    let uids;
    if (sv) uids = sv.members;
    else if (isDM(state.channel)) uids = [state.uid, dmOther(state.channel)];
    else uids = [state.uid, ...knownPeople().map(p => p.uid)].filter(isOnline);
    uids = [...new Set(uids)].sort((a, b) => (isOnline(b) - isOnline(a)) || profile(a).name.localeCompare(profile(b).name));
    $('#members-title').textContent = sv ? 'Membros' : isDM(state.channel) ? 'Nesta conversa' : 'Online';
    $('#online-count').textContent = sv ? `${uids.filter(isOnline).length} online` : uids.length;
    for (const uid of uids) {
      const pres = state.online.find(u => u.uid === uid && u.voice) || null;
      const room = pres && (isDM(pres.voice) ? { name: 'chamada privada' } : findChannel(pres.voice)?.ch);
      const owner = sv && sv.ownerUid === uid;
      const li = el('li', { className: 'member' + (isOnline(uid) ? '' : ' offline'), dataset: { uid }, title: 'Ver perfil' }, avatar(uid),
        el('div', {}, el('span', { textContent: profile(uid).name + (owner ? ' 👑' : '') + (uid === state.uid ? ' (você)' : '') }),
          room ? el('small', { textContent: (pres.sharing ? '🖥️ ao vivo em ' : '🔊 em ') + room.name }) : ''));
      li.onclick = e => { e.stopPropagation(); openUserCard(uid, li); };
      ul.append(li);
    }
  }

  function refreshMe() {
    const a = avatar(state.uid);
    a.id = 'me-avatar';
    $('#me-avatar').replaceWith(a);
    $('#me-name').textContent = profile(state.uid).name;
  }

  // ---------------- Cartão de perfil (com volume, se estiver na chamada) ----------------
  function openUserCard(uid, anchor) {
    const pop = $('#vol-pop');
    const p = profile(uid);
    const isMe = uid === state.uid;
    const av = avatar(uid, 'xl'); av.id = 'uc-avatar';
    $('#uc-avatar').replaceWith(av);
    $('#vol-pop-name').textContent = p.name;
    $('#uc-username').textContent = (p.username ? '@' + p.username : '') + (isOnline(uid) ? ' · online' : ' · offline');
    $('#uc-bio').textContent = p.bio || '';
    $('#uc-since').textContent = p.createdAt ? 'No Ressoa desde ' + new Date(p.createdAt).toLocaleDateString('pt-BR') : '';
    const inMyCall = voice.channel && state.online.some(u => u.uid === uid && u.voice === voice.channel);
    $('#uc-vol').classList.toggle('hidden', isMe || !inMyCall);
    const range = $('#vol-pop-range');
    range.value = voice.settings.userVolumes[uid] ?? 100;
    $('#vol-pop-val').textContent = range.value + '%';
    range.oninput = () => { $('#vol-pop-val').textContent = range.value + '%'; voice.setUserVolume(uid, Number(range.value)); };
    $('#vol-pop-dm').textContent = isMe ? 'Editar perfil' : 'Mandar mensagem';
    $('#vol-pop-dm').onclick = () => { pop.classList.add('hidden'); isMe ? openSettings('tab-profile') : openDM(uid); };
    pop.classList.remove('hidden');
    const r = anchor.getBoundingClientRect();
    const h = pop.offsetHeight;
    let left = r.right + 8;
    if (left + 270 > innerWidth) left = r.left - 270;
    pop.style.left = Math.max(8, left) + 'px';
    pop.style.top = Math.max(8, Math.min(r.top, innerHeight - h - 8)) + 'px';
  }
  document.addEventListener('click', e => { if (!e.target.closest('#vol-pop')) $('#vol-pop').classList.add('hidden'); });

  // ---------------- Palco de transmissões ----------------
  function addTile(connId, stream, local = false) {
    const key = local ? 'local' : stream.id;
    if (document.querySelector(`.tile[data-key="${connId}:${key}"]`)) return;
    const uid = local ? state.uid : uidOfConn(connId);
    const video = el('video', { autoplay: true, playsInline: true, muted: true });
    video.srcObject = stream;
    const fs = el('button', { className: 'fs', textContent: '⛶', title: 'Tela cheia' });
    fs.onclick = e => { e.stopPropagation(); video.requestFullscreen?.(); };
    const tile = el('div', { className: 'tile', dataset: { key: `${connId}:${key}`, conn: connId, uid: uid || '' } }, video,
      el('span', { className: 'label', textContent: local ? 'Sua tela' : `Tela de ${uid ? profile(uid).name : 'alguém'}` }), fs);
    tile.onclick = () => focusTile(tile.classList.contains('focused') ? null : tile);
    $('#stage').append(tile);
    updateStage();
  }
  function focusTile(tile) {
    const stage = $('#stage');
    stage.querySelectorAll('.tile').forEach(t => t.classList.toggle('focused', t === tile));
    stage.classList.toggle('focus', !!tile);
    $('#stage-wrap').classList.toggle('focus', !!tile);
  }
  function removeTile(connId, key) {
    document.querySelectorAll(`.tile[data-conn="${connId}"]`).forEach(t => {
      if (!key || t.dataset.key === `${connId}:${key}`) t.remove();
    });
    if (!$('#stage .tile.focused')) focusTile(null);
    updateStage();
  }
  function updateStage() {
    const count = $('#stage').querySelectorAll('.tile').length;
    $('#stage-wrap').classList.toggle('hidden', !count || state.stageHidden);
    const watch = $('#btn-watch');
    watch.classList.toggle('hidden', !count || !state.stageHidden);
    watch.textContent = `📺 Ver transmissão${count > 1 ? ` (${count})` : ''}`;
  }
  function showStage(connId) {
    state.stageHidden = false;
    updateStage();
    const tile = connId ? document.querySelector(`.tile[data-conn="${connId}"]`) : null;
    if (tile) focusTile(tile);
  }
  $('#stage-hide').onclick = () => { state.stageHidden = true; updateStage(); };
  $('#btn-watch').onclick = () => showStage();

  // clicar numa sala: entra; se já está nela, mostra as transmissões
  function clickVoiceChannel(room) {
    if (voice.channel === room) { showStage(); if (!$('#stage .tile')) toast('Ninguém está transmitindo agora.'); return; }
    joinVoice(room);
  }
  // clicar em quem está AO VIVO: abre a transmissão (entrando na chamada, se precisar)
  function watchStream(uid, room) {
    if (uid === state.uid) { showStage(state.me); return; }
    const pres = state.online.find(u => u.uid === uid && u.voice === room);
    const tile = pres && document.querySelector(`.tile[data-conn="${pres.id}"]`);
    if (voice.channel === room && tile) { showStage(pres.id); return; }
    pendingFocus = uid;
    state.stageHidden = false;
    if (voice.channel !== room) joinVoice(room);
  }

  // ---------------- Controles de voz ----------------
  async function joinVoice(id) {
    if (voice.channel === id) return;
    if (isDM(id) && !isOnline(dmOther(id))) toast(`${channelLabel(id)} está offline. A chamada vai tocar quando entrar.`);
    try {
      await voice.join(id);
      $('#stage').innerHTML = '';
      state.stageHidden = false;
      updateStage();
      updateVoiceUI();
      send({ type: 'voice-state', muted: voice.muted, deafened: voice.deafened, sharing: false });
      Ressoa.emit('voice-join', id);
    } catch (e) {
      pendingFocus = null;
      toast('Não foi possível entrar na chamada: ' + (e.message || e.name));
    }
  }

  function leaveVoice() {
    voice.leave();
    pendingFocus = null;
    $('#stage').innerHTML = '';
    focusTile(null);
    updateStage();
    updateVoiceUI();
    Ressoa.emit('voice-leave');
  }

  function updateVoiceUI() {
    $('#voice-panel').classList.toggle('hidden', !voice.active);
    $('#vp-room').textContent = voice.channel ? roomLabel(voice.channel) : '';
    $('#btn-mute').classList.toggle('on', voice.muted);
    $('#btn-mute').textContent = voice.muted ? '🔇' : '🎙️';
    $('#btn-deafen').classList.toggle('on', voice.deafened);
    $('#btn-share').classList.toggle('sharing', !!voice.screen);
    $('#btn-share').title = voice.screen ? 'Parar de compartilhar' : 'Compartilhar tela';
    $('#btn-call').textContent = voice.channel === state.channel ? '📞 Na chamada' : '📞 Ligar';
    renderSidebar();
  }

  $('#btn-mute').onclick = () => { voice.setMuted(!voice.muted); send({ type: 'voice-state', muted: voice.muted }); updateVoiceUI(); };
  $('#btn-deafen').onclick = () => { voice.setDeafened(!voice.deafened); send({ type: 'voice-state', deafened: voice.deafened }); updateVoiceUI(); };
  $('#btn-leave').onclick = leaveVoice;
  $('#btn-call').onclick = () => { if (isDM(state.channel) && voice.channel !== state.channel) joinVoice(state.channel); };
  $('#btn-share').onclick = async () => {
    if (voice.screen) {
      voice.stopScreen();
      removeTile(state.me, 'local');
      send({ type: 'voice-state', sharing: false });
    } else {
      try {
        const s = await voice.startScreen();
        addTile(state.me, s, true);
        state.stageHidden = false; updateStage();
        send({ type: 'voice-state', sharing: true });
        if (voice.screenAudioDropped) toast('Sua tela está indo sem o som do PC: este sistema não consegue separar as vozes da chamada do resto do áudio, então o som foi desligado para não dar eco.');
      } catch (e) {
        if (!['NotAllowedError', 'AbortError', 'NotFoundError'].includes(e.name)) toast('Falha ao compartilhar tela: ' + (e.message || e.name));
      }
    }
    updateVoiceUI();
  };

  // ---------------- Chamadas privadas: toque ----------------
  let ringCtx = null, ringTimer = null, ringing = null;
  function startRingtone() {
    stopRingtone();
    try { ringCtx = new AudioContext(); } catch { return; }
    const beep = () => {
      [0, 0.25].forEach(offset => {
        const o = ringCtx.createOscillator(), g = ringCtx.createGain();
        o.frequency.value = 660 + offset * 400;
        g.gain.setValueAtTime(0.0001, ringCtx.currentTime + offset);
        g.gain.exponentialRampToValueAtTime(0.15, ringCtx.currentTime + offset + 0.02);
        g.gain.exponentialRampToValueAtTime(0.0001, ringCtx.currentTime + offset + 0.22);
        o.connect(g); g.connect(ringCtx.destination);
        o.start(ringCtx.currentTime + offset); o.stop(ringCtx.currentTime + offset + 0.25);
      });
    };
    beep(); ringTimer = setInterval(beep, 1800);
  }
  function stopRingtone() { clearInterval(ringTimer); ringTimer = null; ringCtx?.close().catch(() => {}); ringCtx = null; }
  function showRing(channel, from) {
    ringing = channel;
    const a = avatar(from, 'xl'); a.id = 'ring-avatar';
    $('#ring-avatar').replaceWith(a);
    $('#ring-title').textContent = `${profile(from).name} está te ligando`;
    $('#ring').classList.remove('hidden');
    startRingtone();
    notify(`${profile(from).name} está te ligando`, 'Abra o Ressoa para atender', channel);
  }
  function hideRing() { ringing = null; $('#ring').classList.add('hidden'); stopRingtone(); }
  $('#ring-accept').onclick = () => { const ch = ringing; hideRing(); openDM(dmOther(ch)); joinVoice(ch); };
  $('#ring-decline').onclick = () => { send({ type: 'call-decline', channel: ringing }); hideRing(); };

  function notify(title, body, channel) {
    if (document.hasFocus() || !('Notification' in window)) return;
    window.ressoaDesktop?.attention?.();
    if (Notification.permission === 'granted') {
      const n = new Notification(title, { body, icon: '/icon.svg' });
      n.onclick = () => { window.focus(); if (channel) { if (isDM(channel)) openDM(dmOther(channel)); else { const f = findChannel(channel); if (f) { state.view = f.sv.id; selectChannel(channel); } } } };
    }
  }
  function ping() {
    try {
      const c = new AudioContext(), o = c.createOscillator(), g = c.createGain();
      o.frequency.value = 880; g.gain.setValueAtTime(0.08, c.currentTime); g.gain.exponentialRampToValueAtTime(0.0001, c.currentTime + 0.25);
      o.connect(g); g.connect(c.destination); o.start(); o.stop(c.currentTime + 0.25); setTimeout(() => c.close(), 400);
    } catch {}
  }

  // ---------------- Envio de mensagens (Enter envia, Shift+Enter quebra linha) ----------------
  let lastTyping = 0;
  const input = $('#input');
  const autoGrow = () => { input.style.height = 'auto'; input.style.height = Math.min(input.scrollHeight, 180) + 'px'; };
  input.addEventListener('input', () => {
    autoGrow();
    if (state.channel && Date.now() - lastTyping > 2000) { lastTyping = Date.now(); send({ type: 'typing', channel: state.channel }); }
  });
  input.addEventListener('keydown', e => {
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); $('#composer').requestSubmit(); }
  });
  $('#composer').onsubmit = e => {
    e.preventDefault();
    const text = input.value.trim();
    if (!text || !state.channel) return;
    input.value = ''; autoGrow();
    if (text.startsWith('/')) {
      const r = Ressoa.runCommand(text);
      if (r.handled) { if (r.text) Ressoa.app.sendMessage(r.text); return; }
    }
    Ressoa.app.sendMessage(text);
  };

  // ---------------- Conexão ----------------
  let retry = 0;
  function applyServer(sv, history) {
    state.servers.set(sv.id, sv);
    if (history) for (const [k, v] of Object.entries(history)) state.history[k] = v;
    // canal aberto foi apagado?
    if (state.channel && !isDM(state.channel) && !findChannel(state.channel)) { setView(state.view); return; }
    if (voice.channel && !isDM(voice.channel) && !findChannel(voice.channel)) leaveVoice();
    renderAll();
    if (state.view === sv.id) {
      $('#channel-title').textContent = state.channel ? channelLabel(state.channel) : 'Pessoas';
    }
  }

  function connect() {
    const proto = location.protocol === 'https:' ? 'wss' : 'ws';
    ws = new WebSocket(`${proto}://${location.host}`);
    ws.onopen = () => { setOffline(false); send({ type: 'hello', token: readLS('ressoa.auth', {}).token }); };
    ws.onmessage = ev => {
      const m = JSON.parse(ev.data);
      switch (m.type) {
        case 'auth-error':
          ws.onclose = null; ws.close();
          localStorage.removeItem('ressoa.auth');
          showLogin(m.error);
          break;
        case 'welcome':
          retry = 0;
          state.me = m.id; voice.myId = m.id; state.uid = m.uid;
          state.history = m.history;
          state.servers = new Map(m.servers.map(sv => [sv.id, sv]));
          state.directory = new Map(m.users.map(u => [u.uid, u]));
          state.meInfo = m.me;
          state.unread = new Map(Object.entries(m.unread || {}));
          applySyncedSettings(m.me.settings);
          if (!m.me.hasPassword && !sessionStorage.getItem('ressoa.protectLater')) showProtect();
          refreshMe();
          setView(state.view);
          Ressoa.emit('ready', Ressoa.app.getUser());
          if ('Notification' in window && Notification.permission === 'default') Notification.requestPermission().catch(() => {});
          break;
        case 'server': {
          const isNew = !state.servers.has(m.server.id);
          applyServer(m.server, m.history);
          if (m.joined && (isNew || pendingOpenServer)) { pendingOpenServer = null; setView(m.server.id); if (isNew) toast(`Bem-vindo(a) a ${m.server.name}!`); }
          break;
        }
        case 'server-removed':
          state.servers.delete(m.id);
          if (voice.channel && !isDM(voice.channel) && !findChannel(voice.channel)) leaveVoice();
          if (state.view === m.id) setView('home'); else renderAll();
          break;
        case 'channel-created':
          if (state.view === m.channel.serverId && m.channel.type === 'text') selectChannel(m.channel.id);
          break;
        case 'error':
          pendingOpenServer = null;
          toast(m.error);
          break;
        case 'user': {
          state.directory.set(m.user.uid, m.user);
          if (m.user.uid === state.uid) refreshMe();
          renderAll();
          if (state.channel && isDM(state.channel)) $('#channel-title').textContent = channelLabel(state.channel);
          // nome e foto atualizados nas mensagens já na tela
          if (state.channel && (state.history[state.channel] || []).some(x => x.authorUid === m.user.uid)) {
            const box = $('#messages'); const fromBottom = box.scrollHeight - box.scrollTop;
            renderMessages(); box.scrollTop = box.scrollHeight - fromBottom;
          }
          if (!state.channel && state.view === 'home') renderPeople();
          break;
        }
        case 'presence': {
          const before = new Map(state.online.map(u => [u.id, u]));
          state.online = m.users;
          for (const u of m.users) if (before.get(u.id)?.sharing && !u.sharing && u.id !== state.me) removeTile(u.id);
          renderAll();
          if (!state.channel && state.view === 'home') renderPeopleList($('#people > div') || el('div'));
          Ressoa.emit('presence', state.online);
          break;
        }
        case 'chat': {
          const msg = m.msg;
          (state.history[msg.channel] ||= []).push(msg);
          state.typing.delete(msg.authorUid);
          if (msg.channel === state.channel) {
            appendMessage(msg);
            if (document.hasFocus() && msg.authorUid !== state.uid) send({ type: 'read', channel: msg.channel, ts: msg.ts });
          }
          if (msg.authorUid !== state.uid && (msg.channel !== state.channel || !document.hasFocus())) {
            if (msg.channel !== state.channel) state.unread.set(msg.channel, (state.unread.get(msg.channel) || 0) + 1);
            const mention = msg.text.toLowerCase().includes('@' + (profile(state.uid).name || '').toLowerCase());
            if (isDM(msg.channel) || mention) { ping(); notify(isDM(msg.channel) ? `Mensagem de ${profile(msg.authorUid).name}` : `${profile(msg.authorUid).name} em #${channelLabel(msg.channel)}`, msg.text.slice(0, 120), msg.channel); }
          }
          renderRail(); renderSidebar(); updateTitle();
          Ressoa.emit('message', msg);
          break;
        }
        case 'history':
          prependHistory(m.channel, m.messages);
          break;
        case 'read':
          if (state.unread.delete(m.channel)) { renderRail(); renderSidebar(); updateTitle(); }
          break;
        case 'settings':
          applySyncedSettings(m.settings);
          break;
        case 'typing':
          state.typing.set(m.uid, { uid: m.uid, channel: m.channel, at: Date.now() });
          renderTyping();
          break;
        case 'ring':
          if (voice.channel !== m.channel) showRing(m.channel, m.from);
          break;
        case 'ring-cancel':
          if (ringing === m.channel) { hideRing(); toast(`Chamada perdida de ${channelLabel(m.channel)}.`, () => openDM(dmOther(m.channel))); }
          break;
        case 'call-declined':
          if (voice.channel === m.channel) {
            toast(`${profile(m.by).name} recusou a chamada.`);
            if (!state.online.some(u => u.voice === m.channel && u.uid !== state.uid)) leaveVoice();
          }
          break;
        case 'voice-kicked':
          leaveVoice();
          toast('Você saiu da chamada (a sala foi apagada ou você saiu do servidor).');
          break;
        default:
          voice.handle(m);
      }
    };
    ws.onclose = () => {
      if (retry >= 1) setOffline(true);
      if (voice.active) leaveVoice();
      setTimeout(connect, Math.min(1000 * 2 ** retry++, 10000));
    };
  }

  function setOffline(on) {
    let bar = $('#offline-bar');
    if (!bar) { bar = el('div', { id: 'offline-bar', className: 'hidden', textContent: 'Sem conexão com o servidor. Reconectando…' }); document.body.append(bar); }
    bar.classList.toggle('hidden', !on);
  }

  // ---------------- Configurações ----------------
  function openSettings(tab) {
    $('#settings').classList.remove('hidden');
    renderProfile(); renderThemeList(); renderThemeEditor(); renderMods();
    switchTab(tab || document.querySelector('#settings .tabs button.active')?.dataset.tab || 'tab-profile');
  }
  function closeSettings() { $('#settings').classList.add('hidden'); stopAudioPreview(); }
  $('#btn-settings').onclick = () => openSettings();
  $('#settings-close').onclick = closeSettings;
  $('#settings').onclick = e => { if (e.target.id === 'settings') closeSettings(); };
  function switchTab(id) {
    document.querySelectorAll('#settings .tabs button').forEach(x => x.classList.toggle('active', x.dataset.tab === id));
    document.querySelectorAll('#settings .tab').forEach(t => t.classList.toggle('hidden', t.id !== id));
    if (id === 'tab-audio') startAudioPreview(); else stopAudioPreview();
  }
  document.querySelectorAll('#settings .tabs button').forEach(b => b.onclick = () => switchTab(b.dataset.tab));

  // ----- Perfil -----
  function renderProfile() {
    const p = profile(state.uid);
    const a = avatar(state.uid, 'xl'); a.id = 'profile-preview';
    $('#profile-preview').replaceWith(a);
    $('#profile-name').value = p.name || '';
    $('#profile-color').value = /^#[0-9a-f]{6}$/i.test(p.color) ? p.color : '#7c5cff';
    $('#profile-bio').value = p.bio || '';
    $('#bio-count').textContent = `${(p.bio || '').length}/190`;
    $('#avatar-remove').classList.toggle('hidden', !p.avatar);
    $('#account-user').textContent = p.username ? '@' + p.username : '(sem usuário)';
    $('#pw-current').parentElement.classList.toggle('hidden', !state.meInfo?.hasPassword);
    $('#account-status').textContent = '';
  }
  $('#profile-bio').oninput = e => ($('#bio-count').textContent = `${e.target.value.length}/190`);
  $('#profile-save').onclick = () => {
    const name = $('#profile-name').value.trim();
    if (!name) return;
    send({ type: 'profile', name, color: $('#profile-color').value, bio: $('#profile-bio').value });
    $('#avatar-status').textContent = 'Perfil salvo ✓';
  };

  // ----- Conta -----
  const authHeaders = () => ({ 'X-Ressoa-Token': readLS('ressoa.auth', {}).token || '' });
  async function postJson(url, body, headers = {}) {
    const r = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body) });
    const data = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(data.error || r.statusText);
    return data;
  }
  $('#pw-save').onclick = async () => {
    const st = $('#account-status');
    if (!state.meInfo?.hasPassword) { $('#settings').classList.add('hidden'); showProtect(); return; }
    try {
      await postJson('/api/account/password', { currentPassword: $('#pw-current').value, newPassword: $('#pw-new').value }, authHeaders());
      $('#pw-current').value = ''; $('#pw-new').value = '';
      st.textContent = 'Senha trocada ✓ (outros aparelhos foram desconectados)';
    } catch (e) { st.textContent = 'Erro: ' + e.message; }
  };
  $('#export-data').onclick = async () => {
    const r = await fetch('/api/me/export', { headers: authHeaders() });
    if (!r.ok) { $('#account-status').textContent = 'Erro ao exportar.'; return; }
    const a = el('a', { href: URL.createObjectURL(await r.blob()), download: 'meus-dados-ressoa.json' });
    a.click(); URL.revokeObjectURL(a.href);
  };
  $('#logout').onclick = async () => {
    if (!state.meInfo?.hasPassword && !confirm('Sua conta ainda não tem senha. Se sair, não vai conseguir voltar para ela. Sair mesmo assim?')) return;
    await fetch('/api/logout', { method: 'POST', headers: authHeaders() }).catch(() => {});
    localStorage.removeItem('ressoa.auth');
    location.reload();
  };
  $('#avatar-remove').onclick = () => {
    send({ type: 'profile', avatar: null });
    state.directory.set(state.uid, { ...profile(state.uid), avatar: null });
    renderProfile();
  };

  // Fotos estáticas são recortadas em quadrado e reduzidas para 256px. GIFs vão como estão (para continuar animados).
  async function prepareAvatar(file) {
    if (file.type === 'image/gif') return file;
    const img = await createImageBitmap(file);
    const size = 256, side = Math.min(img.width, img.height);
    const c = el('canvas', { width: size, height: size });
    c.getContext('2d').drawImage(img, (img.width - side) / 2, (img.height - side) / 2, side, side, 0, 0, size, size);
    return new Promise(res => c.toBlob(res, 'image/webp', 0.9));
  }
  $('#avatar-input').onchange = async e => {
    const file = e.target.files[0];
    e.target.value = '';
    if (!file) return;
    const status = $('#avatar-status');
    if (file.size > 4 * 1024 * 1024) { status.textContent = 'Arquivo muito grande (máx. 4 MB).'; return; }
    status.textContent = 'Enviando…';
    try {
      const body = await prepareAvatar(file);
      const r = await fetch('/api/avatar', { method: 'POST', body, headers: authHeaders() });
      const data = await r.json();
      if (!r.ok) throw new Error(data.error || r.statusText);
      state.directory.set(state.uid, { ...profile(state.uid), avatar: data.avatar });
      renderProfile();
      status.textContent = 'Foto atualizada ✓';
    } catch (err) { status.textContent = 'Erro: ' + err.message; }
  };

  // ----- Temas -----
  function renderThemeList() {
    const grid = $('#theme-list');
    grid.innerHTML = '';
    for (const t of Ressoa.themes) {
      const v = t.vars;
      const card = el('div', { className: 'theme-card' + (Ressoa.currentTheme?.id === t.id ? ' active' : '') },
        el('div', { className: 'swatches' }, ['--bg-app', '--bg-chat', '--accent', '--accent-2', '--text'].map(k => {
          const s = el('span'); s.style.background = v[k] || 'transparent'; return s;
        })),
        t.custom ? el('button', { className: 'del', textContent: '✕', title: 'Remover skin', onclick: e => { e.stopPropagation(); Ressoa.removeTheme(t.id); renderThemeList(); } }) : '',
        el('b', { textContent: t.name }),
        el('small', { textContent: (t.author ? `por ${t.author}` : '') + (t.custom ? ' · importado' : '') }));
      card.onclick = () => { Ressoa.applyTheme(t.id); renderThemeList(); renderThemeEditor(); };
      grid.append(card);
    }
  }
  const EDITABLE = [
    ['--accent', 'Destaque'], ['--accent-2', 'Destaque 2'], ['--bg-app', 'Fundo'], ['--bg-sidebar', 'Barra lateral'],
    ['--bg-chat', 'Chat'], ['--bg-input', 'Campos'], ['--text', 'Texto'], ['--text-muted', 'Texto suave'],
  ];
  function renderThemeEditor() {
    const box = $('#theme-editor');
    box.innerHTML = '';
    const cs = getComputedStyle(document.documentElement);
    for (const [k, label] of EDITABLE) {
      const val = cs.getPropertyValue(k).trim();
      const input = el('input', { type: 'color', value: /^#[0-9a-f]{6}$/i.test(val) ? val : '#000000' });
      input.oninput = () => Ressoa.setOverride(k, input.value);
      box.append(el('label', {}, label, input));
    }
  }
  $('#theme-import').onchange = async e => {
    const file = e.target.files[0];
    if (!file) return;
    try {
      const t = JSON.parse(await file.text());
      Ressoa.registerTheme(t);
      Ressoa.applyTheme(t.id);
      renderThemeList(); renderThemeEditor();
    } catch (err) { alert('Skin inválida: ' + err.message); }
    e.target.value = '';
  };
  $('#theme-export').onclick = () => {
    const blob = new Blob([JSON.stringify(Ressoa.exportCurrent(), null, 2)], { type: 'application/json' });
    const a = el('a', { href: URL.createObjectURL(blob), download: `${Ressoa.currentTheme.id}-custom.json` });
    a.click(); URL.revokeObjectURL(a.href);
  };

  // ----- Mods -----
  function renderMods() {
    const ul = $('#mod-list');
    ul.innerHTML = '';
    if (!Ressoa.modManifests.length) ul.append(el('li', { textContent: 'Nenhum mod encontrado na pasta mods/.' }));
    for (const m of Ressoa.modManifests) {
      const cb = el('input', { type: 'checkbox', checked: Ressoa.modEnabled(m.id) });
      cb.onchange = () => Ressoa.setModEnabled(m.id, cb.checked);
      ul.append(el('li', {}, el('div', {}, el('b', { textContent: `${m.name} ` }), el('span', { className: 'muted', textContent: `v${m.version || '?'}` }),
        el('small', { textContent: m.description || '' })), cb));
    }
  }
  $('#reload').onclick = () => location.reload();

  // ----- Áudio -----
  async function fillDevices() {
    const s = voice.settings;
    const mic = $('#mic-select'), out = $('#out-select');
    mic.innerHTML = ''; out.innerHTML = '';
    mic.append(el('option', { value: '', textContent: 'Padrão do sistema' }));
    out.append(el('option', { value: '', textContent: 'Padrão do sistema' }));
    try {
      const devices = await navigator.mediaDevices.enumerateDevices();
      let i = 0, j = 0;
      for (const d of devices) {
        if (!d.deviceId || d.deviceId === 'default' || d.deviceId === 'communications') continue;
        if (d.kind === 'audioinput') mic.append(el('option', { value: d.deviceId, textContent: d.label || `Microfone ${++i}` }));
        if (d.kind === 'audiooutput') out.append(el('option', { value: d.deviceId, textContent: d.label || `Saída ${++j}` }));
      }
    } catch {}
    mic.value = s.inputId; out.value = s.outputId;
    if (!('setSinkId' in AudioContext.prototype)) { out.disabled = true; out.title = 'Seu navegador não permite escolher a saída'; }
  }
  function renderAudioControls() {
    const s = voice.settings;
    $('#in-vol').value = s.inputVolume; $('#in-vol-val').textContent = s.inputVolume + '%';
    $('#out-vol').value = s.outputVolume; $('#out-vol-val').textContent = s.outputVolume + '%';
    document.querySelectorAll('input[name=suppression]').forEach(r => (r.checked = r.value === s.suppression));
    $('#echo').checked = s.echoCancellation;
    $('#agc').checked = s.autoGain;
    $('#auto-sens').checked = s.autoSensitivity;
    $('#sens').value = s.sensitivity;
    $('#sens').disabled = s.autoSensitivity;
  }
  const dbToPct = db => Math.max(0, Math.min(100, db + 100));
  let monitorOn = false, previewing = false;
  async function startAudioPreview() {
    if (previewing) return;
    previewing = true;
    renderAudioControls();
    voice.onLevel = (db, open, threshold) => {
      $('#meter-fill').style.width = dbToPct(db) + '%';
      $('#meter-fill').classList.toggle('open', open);
      $('#meter-threshold').style.left = dbToPct(threshold) + '%';
      if (voice.settings.autoSensitivity) $('#sens').value = Math.round(threshold);
    };
    try { await voice.startPreview(); } catch (e) { $('#meter-fill').parentElement.title = 'Microfone indisponível: ' + e.message; }
    fillDevices(); // os nomes dos dispositivos só aparecem depois da permissão do microfone
  }
  function stopAudioPreview() {
    if (!previewing) return;
    previewing = false;
    voice.onLevel = null;
    monitorOn = false;
    $('#mic-monitor').textContent = '🎧 Ouvir meu microfone';
    voice.stopPreview();
  }
  const upd = patch => voice.updateSettings(patch).catch(e => alert('Erro no áudio: ' + e.message));
  $('#mic-select').onchange = e => upd({ inputId: e.target.value });
  $('#out-select').onchange = e => upd({ outputId: e.target.value });
  $('#in-vol').oninput = e => { $('#in-vol-val').textContent = e.target.value + '%'; upd({ inputVolume: Number(e.target.value) }); };
  $('#out-vol').oninput = e => { $('#out-vol-val').textContent = e.target.value + '%'; upd({ outputVolume: Number(e.target.value) }); };
  document.querySelectorAll('input[name=suppression]').forEach(r => r.onchange = () => upd({ suppression: r.value }));
  $('#echo').onchange = e => upd({ echoCancellation: e.target.checked });
  $('#agc').onchange = e => upd({ autoGain: e.target.checked });
  $('#auto-sens').onchange = e => { $('#sens').disabled = e.target.checked; upd({ autoSensitivity: e.target.checked }); };
  $('#sens').oninput = e => upd({ sensitivity: Number(e.target.value) });
  $('#mic-monitor').onclick = () => {
    monitorOn = !monitorOn;
    $('#mic-monitor').textContent = monitorOn ? '⏹️ Parar de ouvir' : '🎧 Ouvir meu microfone';
    voice.setMonitor(monitorOn);
  };

  // ---------------- Botões de toolbar de mods ----------------
  function renderToolbar() {
    const bar = $('#toolbar');
    bar.innerHTML = '';
    for (const b of Ressoa.toolbarButtons) bar.append(el('button', { textContent: b.label, title: b.title || '', onclick: () => b.onClick(Ressoa.app) }));
  }
  Ressoa.on('toolbar-changed', renderToolbar);

  // ---------------- Versão desktop: seletor de tela/janela ----------------
  if (window.ressoaDesktop) {
    window.ressoaDesktop.onPickScreen((sources, audioSupported) => {
      const modal = el('div', { className: 'modal' });
      const audioBox = el('input', { type: 'checkbox', checked: localStorage.getItem('ressoa.shareAudio') !== 'false' });
      audioBox.onchange = () => localStorage.setItem('ressoa.shareAudio', String(audioBox.checked));
      let answered = false;
      const onKey = e => { if (e.key === 'Escape') done(null); };
      const done = id => {
        if (answered) return; answered = true;
        modal.remove(); document.removeEventListener('keydown', onKey);
        window.ressoaDesktop.pickScreen(id, audioSupported && audioBox.checked);
      };
      document.addEventListener('keydown', onKey);
      const grid = el('div', { className: 'picker-grid' }, sources.map(s => {
        const item = el('button', { className: 'picker-item', title: s.name }, el('img', { src: s.thumb, alt: '' }), el('span', { textContent: s.name }));
        item.onclick = () => done(s.id);
        return item;
      }));
      modal.append(el('div', { className: 'card wide' },
        el('div', { className: 'settings-head' }, el('h1', { textContent: 'O que você quer compartilhar?' }),
          el('button', { className: 'icon-btn', textContent: '✕', onclick: () => done(null) })),
        grid,
        audioSupported ? el('label', { className: 'share-audio' }, audioBox, ' Transmitir o som do PC (as vozes da chamada não entram)') : ''));
      modal.onclick = e => { if (e.target === modal) done(null); };
      document.body.append(modal);
    });
  }

  // ---------------- Versão desktop: barra de título, cores e preferências do app ----------------
  if (window.ressoaDesktop?.appMenu) {
    document.body.classList.add('desktop', 'platform-' + window.ressoaDesktop.platform);
    const menuBtn = el('button', { className: 'tb-btn', textContent: '☰', title: 'Menu' });
    menuBtn.onclick = () => { const r = menuBtn.getBoundingClientRect(); window.ressoaDesktop.appMenu(r.left, r.bottom); };
    const bar = el('div', { id: 'titlebar' }, menuBtn, el('img', { src: '/icon.svg', alt: '', width: 16, height: 16 }), el('span', { className: 'tb-title', id: 'tb-title', textContent: 'Ressoa' }));
    document.body.prepend(bar);
    const syncColors = () => {
      const cs = getComputedStyle(document.documentElement);
      window.ressoaDesktop.setTitlebarColors(cs.getPropertyValue('--bg-app').trim() || '#0f1020', cs.getPropertyValue('--text').trim() || '#ffffff');
    };
    Ressoa.on('theme', syncColors);
    syncColors();
    Ressoa.on('channel', id => {
      const sv = currentServer();
      $('#tb-title').textContent = 'Ressoa  ·  ' + (!id ? 'Pessoas' : (isDM(id) ? '@' : (sv ? sv.name + '  ›  #' : '#')) + channelLabel(id));
    });
    document.addEventListener('dragstart', e => { if (e.target.tagName === 'IMG' || e.target.tagName === 'A') e.preventDefault(); });
    // soltar um arquivo fora de um campo não abre o arquivo na janela (coisa de navegador)
    for (const ev of ['dragover', 'drop']) window.addEventListener(ev, e => { if (!e.defaultPrevented) e.preventDefault(); });
    // botão do meio e Ctrl+clique não abrem nada estranho
    document.addEventListener('auxclick', e => { if (e.button === 1) e.preventDefault(); });

    // aba "App" nas configurações
    const tabBtn = el('button', { textContent: 'App', dataset: { tab: 'tab-app' } });
    tabBtn.onclick = () => switchTab('tab-app');
    $('#settings .tabs').append(tabBtn);
    const closeBox = el('input', { type: 'checkbox' }), loginBox = el('input', { type: 'checkbox' });
    $('#settings .card').append(el('div', { id: 'tab-app', className: 'tab hidden' },
      el('label', {}, closeBox, ' Ao fechar no X, deixar o Ressoa rodando na bandeja (seus amigos continuam conectados)'),
      el('label', {}, loginBox, ' Abrir o Ressoa quando o computador ligar'),
      el('small', { className: 'muted', textContent: 'Atalhos: Ctrl + e Ctrl - mudam o tamanho, Ctrl 0 volta ao normal, F12 abre as ferramentas para mods.' })));
    window.ressoaDesktop.getPrefs().then(p => { closeBox.checked = p.closeToTray; loginBox.checked = p.openAtLogin; });
    closeBox.onchange = () => window.ressoaDesktop.setPrefs({ closeToTray: closeBox.checked });
    loginBox.onchange = () => window.ressoaDesktop.setPrefs({ openAtLogin: loginBox.checked });
  }

  // ---------------- Versão desktop: link público para amigos ----------------
  if (window.ressoaDesktop?.tunnelStatus) {
    const busy = st => ['starting', 'verifying', 'reconnecting'].includes(st);
    const applyTunnel = st => {
      const url = st.state === 'online' ? st.url : null;
      $('#invite-link-row').classList.toggle('hidden', !url);
      $('#invite-link').value = url || '';
      $('#invite-start').classList.toggle('hidden', st.state !== 'off' && st.state !== 'error');
      $('#invite-start').textContent = st.state === 'error' ? 'Tentar de novo' : 'Gerar link';
      $('#invite-stop').classList.toggle('hidden', st.state === 'off' || st.state === 'error');
      $('#invite-stop').textContent = url ? 'Desligar link' : 'Cancelar';
      const msg = st.state === 'error' ? 'Erro: ' + String(st.message || '').split('\n')[0] : (st.message || '');
      $('#invite-status').textContent = msg;
      $('#invite-status').className = 'tunnel-status ' + st.state;
      $('#btn-invite').classList.toggle('sharing-link', !!url);
      $('#btn-invite').classList.toggle('link-busy', busy(st.state));
      if (prevUrl && url && url !== prevUrl) toast('O link para amigos mudou. Mande o novo link para eles.');
      if (url) prevUrl = url;
    };
    let prevUrl = null;
    window.ressoaDesktop.tunnelStatus().then(s => {
      if (!s.available) return;
      $('#btn-invite').classList.remove('hidden');
      applyTunnel(s);
    });
    window.ressoaDesktop.onTunnelState?.(applyTunnel);
    $('#btn-invite').onclick = () => $('#invite').classList.remove('hidden');
    $('#invite-close').onclick = () => $('#invite').classList.add('hidden');
    $('#invite').onclick = e => { if (e.target.id === 'invite') $('#invite').classList.add('hidden'); };
    window.ressoaDesktop.onTunnelProgress(p => { $('#invite-status').textContent = `Baixando componente da Cloudflare (só na primeira vez)… ${Math.round(p * 100)}%`; });
    $('#invite-start').onclick = () => {
      prevUrl = null;
      window.ressoaDesktop.startTunnel().catch(e => console.warn('link:', e));
    };
    $('#invite-stop').onclick = async () => { await window.ressoaDesktop.stopTunnel(); prevUrl = null; };
    $('#invite-copy').onclick = async () => {
      await window.ressoaDesktop.copy($('#invite-link').value);
      $('#invite-copy').textContent = 'Copiado ✓';
      setTimeout(() => ($('#invite-copy').textContent = 'Copiar'), 1500);
    };
  }

  // ---------------- Preferências sincronizadas entre aparelhos ----------------
  // Tema, skins importadas, ajustes de cor, mods ligados e áudio (menos os dispositivos, que mudam de PC para PC).
  const SYNC_KEYS = ['ressoa.theme', 'ressoa.customThemes', 'ressoa.themeOverrides', 'ressoa.mods'];
  function collectSettings() {
    const out = {};
    for (const k of SYNC_KEYS) { const v = localStorage.getItem(k); if (v !== null) out[k] = v; }
    const { inputId, outputId, ...audio } = voice.settings;
    out.audio = audio;
    return out;
  }
  let lastSynced = null;
  function applySyncedSettings(st) {
    if (!st || !Object.keys(st).length) { lastSynced = JSON.stringify(collectSettings()); send({ type: 'settings', settings: collectSettings() }); return; }
    for (const k of SYNC_KEYS) if (typeof st[k] === 'string') localStorage.setItem(k, st[k]);
    if (st.audio) voice.updateSettings({ ...st.audio, userVolumes: { ...st.audio.userVolumes } }).catch(() => {});
    Ressoa.loadThemes();
    lastSynced = JSON.stringify(collectSettings());
  }
  setInterval(() => {
    if (!state.uid || lastSynced === null) return;
    const cur = JSON.stringify(collectSettings());
    if (cur !== lastSynced) { lastSynced = cur; send({ type: 'settings', settings: JSON.parse(cur) }); }
  }, 2000);

  // marca como lido ao voltar para a janela
  window.addEventListener('focus', () => {
    const list = state.history[state.channel] || [];
    if (list.length) send({ type: 'read', channel: state.channel, ts: list.at(-1).ts });
  });

  // ---------------- Entrar / criar conta ----------------
  let loginMode = 'login';
  function setLoginMode(mode) {
    loginMode = mode;
    document.querySelectorAll('#login .tabs button').forEach(b => b.classList.toggle('active', b.dataset.mode === mode));
    document.querySelectorAll('#login .reg-only').forEach(e => e.classList.toggle('hidden', mode !== 'register'));
    $('#login-submit').textContent = mode === 'register' ? 'Criar conta' : 'Entrar';
    $('#login-pass').autocomplete = mode === 'register' ? 'new-password' : 'current-password';
    $('#login-error').classList.add('hidden');
  }
  document.querySelectorAll('#login .tabs button').forEach(b => b.onclick = () => setLoginMode(b.dataset.mode));
  function showLogin(error) {
    $('#login').classList.remove('hidden');
    $('#login-server-wrap').classList.toggle('hidden', !state.config.passwordRequired);
    $('#login-error').textContent = error || '';
    $('#login-error').classList.toggle('hidden', !error);
  }
  $('#login-form').onsubmit = async e => {
    e.preventDefault();
    const body = {
      username: $('#login-user').value.trim(), password: $('#login-pass').value,
      name: $('#login-name').value.trim(), color: $('#login-color').value, serverPassword: $('#login-server-pass').value,
    };
    $('#login-submit').disabled = true;
    try {
      const data = await postJson(loginMode === 'register' ? '/api/register' : '/api/login', body);
      localStorage.setItem('ressoa.auth', JSON.stringify(data));
      $('#login').classList.add('hidden');
      $('#login-pass').value = '';
      connect();
    } catch (err) { showLogin(err.message); }
    finally { $('#login-submit').disabled = false; }
  };

  function showProtect() {
    $('#protect').classList.remove('hidden');
    $('#protect-server-wrap').classList.toggle('hidden', !state.config.passwordRequired);
  }
  $('#protect-later').onclick = () => { sessionStorage.setItem('ressoa.protectLater', '1'); $('#protect').classList.add('hidden'); };
  $('#protect-form').onsubmit = async e => {
    e.preventDefault();
    try {
      await postJson('/api/register', { username: $('#protect-user').value.trim(), password: $('#protect-pass').value, serverPassword: $('#protect-server-pass').value }, authHeaders());
      state.meInfo.hasPassword = true;
      $('#protect').classList.add('hidden');
      Ressoa.app.systemMessage('Conta protegida ✓ Agora você pode entrar de qualquer aparelho com seu usuário e senha.');
    } catch (err) { $('#protect-error').textContent = err.message; $('#protect-error').classList.remove('hidden'); }
  };

  (async function init() {
    try { state.config = await (await fetch('/api/config')).json(); } catch {}
    if (state.config.iceServers) voice.iceServers = state.config.iceServers;
    await Ressoa.loadThemes();
    await Ressoa.loadMods();
    renderToolbar();
    $('#login-color').value = '#' + ['7c5cff', '20d6b5', 'ff5c7a', 'f5a524', '3b8ad9', 'e05cd6', '2ee59d'][Math.floor(Math.random() * 7)];
    if (readLS('ressoa.auth', {}).token) connect();
    else showLogin();
  })();

  $('#me-name').title = 'Editar perfil';
  $('#me-name').onclick = () => openSettings('tab-profile');
})();
