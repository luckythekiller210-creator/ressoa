// Ressoa: voz e compartilhamento de tela via WebRTC (malha P2P, padrão "perfect negotiation"),
// com processamento de áudio: supressão de ruído (navegador ou RNNoise), ganho, sensibilidade (noise gate),
// escolha de dispositivos de entrada/saída e volume por pessoa.

const AUDIO_DEFAULTS = {
  inputId: '', outputId: '',
  inputVolume: 100, outputVolume: 100,       // %
  autoSensitivity: true, sensitivity: -50,  // dB (limiar do noise gate)
  suppression: 'rnnoise',                   // 'off' | 'browser' | 'rnnoise'
  echoCancellation: true, autoGain: true,
  userVolumes: {},                          // uid -> %
};

class Voice {
  constructor({ send, onRemoteVideo, onRemoteVideoGone, onSpeaking, onLocalScreenEnded }) {
    Object.assign(this, { send, onRemoteVideo, onRemoteVideoGone, onSpeaking, onLocalScreenEnded });
    this.myId = null;
    this.iceServers = [{ urls: ['stun:stun.l.google.com:19302'] }];
    this.channel = null;
    this.peers = new Map();      // connId -> { pc, polite, makingOffer, ignoreOffer, uid, audio: Map(streamId -> {el, src, gain}) }
    this.uidOf = () => null;     // definido pelo app: connId -> uid
    this.screen = null;
    this.muted = false;
    this.deafened = false;
    let saved = {};
    try { saved = JSON.parse(localStorage.getItem('ressoa.audio')) || {}; } catch {}
    this.settings = { ...AUDIO_DEFAULTS, ...saved, userVolumes: { ...(saved.userVolumes || {}) } };
    this.mic = null;             // { raw, ctx, out (MediaStream), nodes }
    this.preview = false;
    this.onLevel = null;         // callback(dB, gateOpen) para o medidor nas configurações
    this.outCtx = null;
    this.master = null;
    this.remoteMeters = new Map(); // connId -> { analyser, data, speaking }
    this.meterTimer = null;
  }

  get active() { return !!this.channel; }
  saveSettings() { localStorage.setItem('ressoa.audio', JSON.stringify(this.settings)); }

  // ================= Microfone e processamento =================
  async buildMic() {
    if (!navigator.mediaDevices?.getUserMedia) throw new Error('Seu navegador bloqueou o microfone. Use http://localhost ou HTTPS.');
    const s = this.settings;
    const getRaw = deviceId => navigator.mediaDevices.getUserMedia({
      audio: {
        deviceId: deviceId ? { exact: deviceId } : undefined,
        echoCancellation: s.echoCancellation,
        noiseSuppression: s.suppression === 'browser',
        autoGainControl: s.autoGain,
        channelCount: 1,
      },
    });
    let raw;
    try { raw = await getRaw(s.inputId); }
    catch (e) {
      // o dispositivo salvo pode ter sido removido: tenta o padrão
      if (!s.inputId || !['OverconstrainedError', 'NotFoundError'].includes(e.name)) throw e;
      s.inputId = ''; this.saveSettings();
      raw = await getRaw('');
    }

    const ctx = new AudioContext({ sampleRate: 48000 });
    const src = ctx.createMediaStreamSource(raw);
    let head = src;
    let rnnoise = null;
    if (s.suppression === 'rnnoise') {
      try {
        const lib = await import('/vendor/nsup/index.js');
        Voice._rnnoiseWasm ||= await lib.loadRnnoise({ url: '/vendor/nsup/rnnoise.wasm', simdUrl: '/vendor/nsup/rnnoise_simd.wasm' });
        await ctx.audioWorklet.addModule('/vendor/nsup/rnnoise/workletProcessor.js');
        rnnoise = new lib.RnnoiseWorkletNode(ctx, { maxChannels: 1, wasmBinary: Voice._rnnoiseWasm });
        head.connect(rnnoise); head = rnnoise;
      } catch (e) { console.warn('RNNoise indisponível, seguindo sem ele', e); }
    }
    const gain = ctx.createGain();
    gain.gain.value = s.inputVolume / 100;
    const analyser = ctx.createAnalyser();
    analyser.fftSize = 1024;
    const gate = ctx.createGain();
    gate.gain.value = 0;
    const dest = ctx.createMediaStreamDestination();
    head.connect(gain); gain.connect(analyser); gain.connect(gate); gate.connect(dest);

    const mic = {
      raw, ctx, out: dest.stream, rnnoise,
      nodes: { gain, analyser, gate, dest },
      data: new Float32Array(analyser.fftSize), open: false, lastLoud: 0, floor: -70, monitor: null,
    };
    mic.timer = setInterval(() => this.processGate(mic), 20);
    this.applyTrackEnabled(mic);
    return mic;
  }

  processGate(mic) {
    const { analyser, gate } = mic.nodes;
    analyser.getFloatTimeDomainData(mic.data);
    let sum = 0;
    for (const x of mic.data) sum += x * x;
    const db = 20 * Math.log10(Math.sqrt(sum / mic.data.length) + 1e-9);
    // estimativa do ruído de fundo para o modo automático
    mic.floor = db < mic.floor ? db : mic.floor + 0.02;
    const threshold = this.settings.autoSensitivity ? Math.max(mic.floor + 12, -65) : this.settings.sensitivity;
    const now = performance.now();
    if (db > threshold) mic.lastLoud = now;
    const open = now - mic.lastLoud < 250; // segura 250 ms depois de parar de falar
    if (open !== mic.open) {
      mic.open = open;
      gate.gain.setTargetAtTime(open ? 1 : 0, mic.ctx.currentTime, open ? 0.005 : 0.05);
      if (this.channel) this.onSpeaking?.(this.myId, open && !this.muted && !this.deafened);
    }
    mic.threshold = threshold;
    this.onLevel?.(db, open, threshold);
  }

  applyTrackEnabled(mic = this.mic) {
    mic?.out.getAudioTracks().forEach(t => (t.enabled = !this.muted && !this.deafened));
  }

  destroyMic(mic) {
    if (!mic) return;
    clearInterval(mic.timer);
    mic.monitor?.pause();
    mic.rnnoise?.destroy?.();
    mic.raw.getTracks().forEach(t => t.stop());
    mic.out.getTracks().forEach(t => t.stop());
    mic.ctx.close().catch(() => {});
  }

  async rebuildMic() {
    if (!this.mic) return;
    const old = this.mic;
    const fresh = await this.buildMic();
    const track = fresh.out.getAudioTracks()[0];
    this.peers.forEach(({ pc }) => pc.getSenders().forEach(s => { if (s.track && old.out.getTracks().includes(s.track)) s.replaceTrack(track); }));
    if (old.monitor) this.setMonitor(true, fresh);
    this.mic = fresh;
    this.destroyMic(old);
  }

  // Atualiza configurações; refaz o microfone só quando precisa.
  async updateSettings(patch) {
    const needsRebuild = ['inputId', 'suppression', 'echoCancellation', 'autoGain'].some(k => k in patch && patch[k] !== this.settings[k]);
    Object.assign(this.settings, patch);
    this.saveSettings();
    if (this.mic) this.mic.nodes.gain.gain.value = this.settings.inputVolume / 100;
    if (this.master) this.master.gain.value = this.deafened ? 0 : this.settings.outputVolume / 100;
    if ('outputId' in patch) await this.applyOutputDevice();
    if ('userVolumes' in patch) this.applyUserVolumes();
    if (needsRebuild) await this.rebuildMic();
  }

  // Teste de microfone nas configurações (funciona fora de chamada também)
  async startPreview() {
    this.preview = true;
    if (!this.mic) this.mic = await this.buildMic();
  }
  stopPreview() {
    this.preview = false;
    this.setMonitor(false);
    if (!this.channel && this.mic) { this.destroyMic(this.mic); this.mic = null; }
  }
  setMonitor(on, mic = this.mic) {
    if (!mic) return;
    if (mic.monitor) { mic.monitor.pause(); mic.monitor.srcObject = null; mic.monitor = null; }
    if (on) {
      const el = new Audio();
      el.srcObject = mic.out;
      if (this.settings.outputId && el.setSinkId) el.setSinkId(this.settings.outputId).catch(() => {});
      el.play().catch(() => {});
      mic.monitor = el;
    }
  }

  // ================= Saída =================
  ensureOutput() {
    if (this.outCtx) return;
    this.outCtx = new AudioContext();
    this.master = this.outCtx.createGain();
    this.master.gain.value = this.deafened ? 0 : this.settings.outputVolume / 100;
    this.master.connect(this.outCtx.destination);
    this.applyOutputDevice();
  }
  async applyOutputDevice() {
    if (!this.outCtx) return;
    if (this.outCtx.setSinkId) {
      try { await this.outCtx.setSinkId(this.settings.outputId || ''); } catch (e) { console.warn('não foi possível trocar a saída', e); }
    }
  }
  applyUserVolumes() {
    this.peers.forEach((p, id) => {
      const uid = this.uidOf(id);
      const v = (this.settings.userVolumes[uid] ?? 100) / 100;
      p.audio.forEach(a => (a.gain.gain.value = v));
    });
  }
  setUserVolume(uid, pct) {
    this.settings.userVolumes[uid] = pct;
    this.saveSettings();
    this.applyUserVolumes();
  }

  // ================= Entrar / sair =================
  async join(channel) {
    if (this.channel === channel) return;
    if (this.channel) this.leave(false);
    if (!this.mic) this.mic = await this.buildMic();
    this.ensureOutput();
    this.outCtx.resume();
    this.mic.ctx.resume();
    this.channel = channel;
    this.applyTrackEnabled();
    this.startMeters();
    this.send({ type: 'voice-join', channel });
  }

  leave(notify = true) {
    if (!this.channel) return;
    this.stopScreen();
    for (const id of [...this.peers.keys()]) this.closePeer(id);
    if (!this.preview) { this.destroyMic(this.mic); this.mic = null; }
    clearInterval(this.meterTimer); this.meterTimer = null;
    this.channel = null;
    if (notify) this.send({ type: 'voice-leave' });
  }

  // ================= Sinalização =================
  handle(msg) {
    switch (msg.type) {
      case 'voice-peers': msg.peers.forEach(id => this.ensurePeer(id)); break;
      case 'peer-joined': this.ensurePeer(msg.id); break;
      case 'peer-left': this.closePeer(msg.id); break;
      case 'signal': this.onSignal(msg.from, msg.data); break;
    }
  }

  ensurePeer(id) {
    if (this.peers.has(id)) return this.peers.get(id);
    const pc = new RTCPeerConnection({ iceServers: this.iceServers });
    const peer = { pc, polite: this.myId < id, makingOffer: false, ignoreOffer: false, audio: new Map() };
    this.peers.set(id, peer);

    if (this.mic) this.mic.out.getTracks().forEach(t => pc.addTrack(t, this.mic.out));
    this.screen?.getTracks().forEach(t => pc.addTrack(t, this.screen));

    pc.onnegotiationneeded = async () => {
      try {
        peer.makingOffer = true;
        await pc.setLocalDescription();
        this.send({ type: 'signal', to: id, data: { description: pc.localDescription } });
      } catch (e) { console.error('negociação falhou', e); }
      finally { peer.makingOffer = false; }
    };
    pc.onicecandidate = ({ candidate }) => { if (candidate) this.send({ type: 'signal', to: id, data: { candidate } }); };
    pc.onconnectionstatechange = () => { if (pc.connectionState === 'failed') pc.restartIce(); };

    pc.ontrack = ({ track, streams }) => {
      const stream = streams[0] || new MediaStream([track]);
      if (track.kind === 'audio') {
        if (peer.audio.has(stream.id)) return;
        this.ensureOutput();
        // o Chrome só entrega áudio WebRTC ao WebAudio se o stream estiver ligado a um <audio> (mudo)
        const el = new Audio(); el.muted = true; el.srcObject = stream; el.play().catch(() => {});
        const src = this.outCtx.createMediaStreamSource(stream);
        const gain = this.outCtx.createGain();
        gain.gain.value = (this.settings.userVolumes[this.uidOf(id)] ?? 100) / 100;
        src.connect(gain); gain.connect(this.master);
        peer.audio.set(stream.id, { el, src, gain });
        if (!this.remoteMeters.has(id)) {
          const analyser = this.outCtx.createAnalyser(); analyser.fftSize = 512;
          src.connect(analyser);
          this.remoteMeters.set(id, { analyser, data: new Float32Array(512), speaking: false, last: 0 });
        }
      } else {
        this.onRemoteVideo?.(id, stream);
        const gone = () => this.onRemoteVideoGone?.(id, stream.id);
        stream.onremovetrack = () => { if (!stream.getVideoTracks().length) gone(); };
        track.onended = gone;
      }
    };
    return peer;
  }

  async onSignal(from, { description, candidate }) {
    const peer = this.ensurePeer(from);
    const { pc } = peer;
    try {
      if (description) {
        const collision = description.type === 'offer' && (peer.makingOffer || pc.signalingState !== 'stable');
        peer.ignoreOffer = !peer.polite && collision;
        if (peer.ignoreOffer) return;
        await pc.setRemoteDescription(description);
        if (description.type === 'offer') {
          await pc.setLocalDescription();
          this.send({ type: 'signal', to: from, data: { description: pc.localDescription } });
        }
      } else if (candidate) {
        try { await pc.addIceCandidate(candidate); } catch (e) { if (!peer.ignoreOffer) throw e; }
      }
    } catch (e) { console.error('erro de sinalização', e); }
  }

  closePeer(id) {
    const peer = this.peers.get(id);
    if (!peer) return;
    peer.audio.forEach(a => { a.src.disconnect(); a.gain.disconnect(); a.el.srcObject = null; });
    peer.pc.close();
    this.peers.delete(id);
    this.remoteMeters.delete(id);
    this.onRemoteVideoGone?.(id, null);
  }

  startMeters() {
    if (this.meterTimer) return;
    this.meterTimer = setInterval(() => {
      const now = performance.now();
      for (const [id, m] of this.remoteMeters) {
        m.analyser.getFloatTimeDomainData(m.data);
        let sum = 0; for (const x of m.data) sum += x * x;
        if (20 * Math.log10(Math.sqrt(sum / m.data.length) + 1e-9) > -50) m.last = now;
        const speaking = now - m.last < 250;
        if (speaking !== m.speaking) { m.speaking = speaking; this.onSpeaking?.(id, speaking); }
      }
    }, 60);
  }

  // ================= Controles =================
  setMuted(v) { this.muted = v; this.applyTrackEnabled(); if (v) this.onSpeaking?.(this.myId, false); }
  setDeafened(v) {
    this.deafened = v;
    if (this.master) this.master.gain.value = v ? 0 : this.settings.outputVolume / 100;
    this.applyTrackEnabled();
  }

  async startScreen() {
    if (!navigator.mediaDevices?.getDisplayMedia) throw new Error('Compartilhamento de tela não suportado aqui (precisa de HTTPS ou localhost, no computador).');
    // restrictOwnAudio: tira do áudio transmitido o som do próprio Ressoa (as vozes da chamada), evitando eco
    this.screen = await navigator.mediaDevices.getDisplayMedia({
      video: { frameRate: 30 },
      audio: { restrictOwnAudio: true, suppressLocalAudioPlayback: false, echoCancellation: false, noiseSuppression: false, autoGainControl: false },
      systemAudio: 'include', selfBrowserSurface: 'exclude', surfaceSwitching: 'include',
    });
    const v = this.screen.getVideoTracks()[0];
    const a = this.screen.getAudioTracks()[0];
    this.screenAudioDropped = false;
    if (a) {
      const isolated = a.getSettings().restrictOwnAudio === true;
      const surface = v?.getSettings().displaySurface;
      // áudio de outra aba nunca tem as vozes; áudio do PC inteiro/janela só serve se o sistema conseguiu separar
      if (!isolated && surface !== 'browser') { a.stop(); this.screen.removeTrack(a); this.screenAudioDropped = true; }
    }
    if (v) {
      v.contentHint = 'detail';
      v.onended = () => { this.stopScreen(); this.onLocalScreenEnded?.(); };
    }
    this.peers.forEach(({ pc }) => this.screen.getTracks().forEach(t => pc.addTrack(t, this.screen)));
    return this.screen;
  }

  stopScreen() {
    if (!this.screen) return;
    const tracks = this.screen.getTracks();
    this.peers.forEach(({ pc }) => pc.getSenders().forEach(s => { if (s.track && tracks.includes(s.track)) pc.removeTrack(s); }));
    tracks.forEach(t => t.stop());
    this.screen = null;
  }
}
window.Voice = Voice;
