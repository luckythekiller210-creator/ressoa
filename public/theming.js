// Ressoa: sistema de temas (skins) e API de mods.
// Temas = manifestos JSON com variáveis CSS (+ CSS extra opcional).
// Mods  = scripts que chamam Ressoa.registerMod({ id, name, setup(api) { ... } }).
(function () {
  const LS_THEME = 'ressoa.theme';
  const LS_CUSTOM = 'ressoa.customThemes';
  const LS_OVERRIDES = 'ressoa.themeOverrides';
  const LS_MODS = 'ressoa.mods';

  const listeners = {};          // evento -> [fn]
  const commands = {};           // nome -> { desc, run, mod }
  const transforms = [];         // fn(html, msg) -> html
  const toolbarButtons = [];     // { label, title, onClick, mod }
  const mods = {};               // id -> definição registrada
  let themes = [];               // temas do servidor + importados
  let current = null;

  const read = (k, d) => { try { return JSON.parse(localStorage.getItem(k)) ?? d; } catch { return d; } };
  const write = (k, v) => localStorage.setItem(k, JSON.stringify(v));

  // ---------------- Temas ----------------
  function validTheme(t) {
    return t && typeof t.id === 'string' && typeof t.name === 'string' && t.vars && typeof t.vars === 'object';
  }

  function applyTheme(id) {
    const t = themes.find(x => x.id === id) || themes[0];
    if (!t) return;
    current = t;
    const root = document.documentElement;
    // limpa variáveis antigas
    for (const p of [...root.style]) if (p.startsWith('--')) root.style.removeProperty(p);
    const overrides = read(LS_OVERRIDES, {})[t.id] || {};
    for (const [k, v] of Object.entries({ ...t.vars, ...overrides })) {
      if (k.startsWith('--')) root.style.setProperty(k, String(v));
    }
    document.getElementById('theme-extra-css').textContent = typeof t.css === 'string' ? t.css : '';
    localStorage.setItem(LS_THEME, t.id);
    emit('theme', t);
  }

  async function loadThemes() {
    let server = [];
    try { server = await (await fetch('/api/themes')).json(); } catch {}
    const custom = read(LS_CUSTOM, []).map(t => ({ ...t, custom: true }));
    themes = [...server, ...custom].filter(validTheme);
    applyTheme(localStorage.getItem(LS_THEME) || 'aurora');
  }

  function registerTheme(t, persist = true) {
    if (!validTheme(t)) throw new Error('Tema inválido: precisa de id, name e vars');
    themes = themes.filter(x => x.id !== t.id);
    themes.push({ ...t, custom: persist });
    if (persist) write(LS_CUSTOM, [...read(LS_CUSTOM, []).filter(x => x.id !== t.id), t]);
    emit('themes-changed', themes);
  }

  function removeTheme(id) {
    write(LS_CUSTOM, read(LS_CUSTOM, []).filter(x => x.id !== id));
    themes = themes.filter(x => x.id !== id);
    if (current && current.id === id) applyTheme('aurora');
    emit('themes-changed', themes);
  }

  function setOverride(varName, value) {
    const all = read(LS_OVERRIDES, {});
    all[current.id] = { ...(all[current.id] || {}), [varName]: value };
    write(LS_OVERRIDES, all);
    document.documentElement.style.setProperty(varName, value);
  }

  function exportCurrent() {
    const overrides = read(LS_OVERRIDES, {})[current.id] || {};
    return {
      id: current.id + '-custom', name: current.name + ' (personalizado)', author: '', version: '1.0.0',
      vars: { ...current.vars, ...overrides }, ...(current.css ? { css: current.css } : {}),
    };
  }

  // ---------------- Eventos ----------------
  function on(evt, fn) { (listeners[evt] ||= []).push(fn); }
  function emit(evt, ...args) {
    for (const fn of listeners[evt] || []) {
      try { fn(...args); } catch (e) { console.error(`[Ressoa] erro no listener de "${evt}":`, e); }
    }
  }

  // ---------------- Mods ----------------
  function modEnabled(id) { const s = read(LS_MODS, {}); return s[id] !== false; }
  function setModEnabled(id, v) { const s = read(LS_MODS, {}); s[id] = v; write(LS_MODS, s); }

  function makeApi(mod) {
    return {
      version: '0.1',
      on,
      addCommand(name, desc, run) { commands[name.replace(/^\//, '')] = { desc, run, mod: mod.id }; },
      addMessageTransform(fn) { transforms.push(fn); },
      addStyle(css) { const s = document.createElement('style'); s.dataset.mod = mod.id; s.textContent = css; document.head.appendChild(s); },
      addToolbarButton(btn) { toolbarButtons.push({ ...btn, mod: mod.id }); emit('toolbar-changed'); },
      registerTheme: t => registerTheme(t, false),
      setTheme: applyTheme,
      // preenchidos pelo app.js:
      sendMessage: text => Ressoa.app.sendMessage(text),
      notify: text => Ressoa.app.systemMessage(text),
      getUser: () => Ressoa.app.getUser(),
      getChannel: () => Ressoa.app.getChannel(),
    };
  }

  function registerMod(def) {
    if (!def || !def.id || typeof def.setup !== 'function') return console.warn('[Ressoa] mod inválido', def);
    if (mods[def.id]) return;
    mods[def.id] = def;
    try { def.setup(makeApi(def)); console.info(`[Ressoa] mod carregado: ${def.name || def.id}`); }
    catch (e) { console.error(`[Ressoa] falha ao iniciar mod ${def.id}:`, e); }
  }

  let modManifests = [];
  async function loadMods() {
    try { modManifests = await (await fetch('/api/mods')).json(); } catch { modManifests = []; }
    await Promise.all(modManifests.filter(m => modEnabled(m.id)).map(m => new Promise(res => {
      const s = document.createElement('script');
      s.src = m.url; s.onload = res; s.onerror = () => { console.error('[Ressoa] não carregou', m.url); res(); };
      document.head.appendChild(s);
    })));
  }

  // Executa "/comando args". Retorna { handled, text } onde text (se houver) é enviado ao chat.
  function runCommand(input) {
    const m = input.match(/^\/(\S+)\s*([\s\S]*)$/);
    if (!m) return { handled: false };
    if (m[1] === 'ajuda' || m[1] === 'help') {
      const list = Object.entries(commands).map(([n, c]) => `/${n}: ${c.desc}`).join('\n') || 'Nenhum comando instalado.';
      Ressoa.app.systemMessage('Comandos disponíveis:\n/ajuda: mostra esta lista\n' + list);
      return { handled: true };
    }
    const cmd = commands[m[1]];
    if (!cmd) return { handled: false };
    try { const out = cmd.run(m[2], Ressoa.app); return { handled: true, text: typeof out === 'string' ? out : null }; }
    catch (e) { console.error(e); Ressoa.app.systemMessage('Erro no comando /' + m[1]); return { handled: true }; }
  }

  function transformMessage(html, msg) {
    return transforms.reduce((acc, fn) => { try { return fn(acc, msg) ?? acc; } catch (e) { console.error(e); return acc; } }, html);
  }

  window.Ressoa = {
    registerMod, registerTheme, removeTheme, applyTheme, loadThemes, loadMods, setOverride, exportCurrent,
    on, emit, runCommand, transformMessage, setModEnabled, modEnabled,
    get themes() { return themes; }, get currentTheme() { return current; },
    get toolbarButtons() { return toolbarButtons; }, get modManifests() { return modManifests; },
    app: null,
  };
})();
