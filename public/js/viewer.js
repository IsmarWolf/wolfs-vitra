/* Viewer page. Works two ways:
 *  - opened from the host's link (http://IP:PORT/#k=KEY): talks to the host
 *    PC's server, receives video over WebRTC, falls back to JPEG frames;
 *  - opened as a saved file (assistir.html): connects with an invite code. */
(function () {
  'use strict';

  var $ = function (id) { return document.getElementById(id); };
  var params = new URLSearchParams(location.hash.slice(1));
  var key = params.get('k') || '';
  var isServer = /^https?:$/.test(location.protocol) && !!key;

  var RTC_TIMEOUT_MS = 15000;
  // Backup mode only after this many direct attempts in a row did not work.
  var RTC_TRIES = 2;
  var rtcFails = 0;
  var ws = null;
  var pc = null;
  var pendingCandidates = [];
  var rtcTimer = null;
  var mode = 'rtc'; // rtc | jpeg
  var fatal = false;
  var hostSettings = null;
  var iceServers = [];
  var myName = '';

  // ---------- UI helpers ----------
  var overlays = ['ovJoin', 'ovCode', 'ovWait', 'ovError'];
  var focusFor = { ovJoin: 'name', ovCode: 'offerCode', ovError: 'btnRetry' };
  function show(id) {
    overlays.forEach(function (o) { $(o).classList.toggle('hidden', o !== id); });
    var f = focusFor[id] && $(focusFor[id]);
    // Move keyboard focus into the dialog (not on phones, where it would pop the keyboard up).
    if (f && typeof f.focus === 'function' && !(id === 'ovJoin' && isTouch())) f.focus();
    if (!id) poke();
  }
  function isTouch() {
    return typeof matchMedia === 'function' && matchMedia('(pointer: coarse)').matches;
  }
  function wait(text, sub) { $('waitText').textContent = text; $('waitSub').textContent = sub || ''; show('ovWait'); }
  function fail(title, text, canRetry) {
    $('errTitle').textContent = title;
    $('errText').textContent = text;
    $('btnRetry').classList.toggle('hidden', canRetry === false);
    show('ovError');
  }

  // Controls fade out after a few seconds. Mouse: they come back when it moves.
  // Touch: a tap on the picture shows or hides them.
  var idleTimer = null;
  function setIdle(on) { $('stage').classList.toggle('idle', on); }
  function poke() {
    setIdle(false);
    clearTimeout(idleTimer);
    idleTimer = setTimeout(function () {
      if (anyOverlay()) return;
      setIdle(true);
    }, isTouch() ? 4000 : 3000);
  }
  function anyOverlay() {
    return overlays.some(function (o) { return !$(o).classList.contains('hidden'); });
  }
  document.addEventListener('pointermove', function (e) { if (e.pointerType === 'mouse') poke(); }, { passive: true });
  document.addEventListener('keydown', poke);
  $('stage').addEventListener('pointerup', function (e) {
    if (e.pointerType === 'mouse') return;
    var t = e.target;
    if (t !== $('stage') && t !== $('video') && t !== $('canvas')) { poke(); return; }
    if ($('stage').classList.contains('idle')) poke();
    else { clearTimeout(idleTimer); setIdle(true); }
  });

  function setBtn(id, on, label, lblId) {
    var b = $(id);
    b.classList.toggle('is-on', on);
    if (b.setAttribute) b.setAttribute('aria-pressed', on ? 'true' : 'false');
    if (label && lblId) $(lblId).textContent = label;
  }

  var fits = [['', 'Inteira'], ['fit-cover', 'Preencher'], ['fit-native', 'Tamanho real']];
  var fitIdx = 0;
  $('btnFit').onclick = function () {
    $('stage').classList.remove('fit-cover', 'fit-native');
    fitIdx = (fitIdx + 1) % fits.length;
    if (fits[fitIdx][0]) $('stage').classList.add(fits[fitIdx][0]);
    $('lblFit').textContent = fits[fitIdx][1];
    if ($('btnFit').setAttribute) $('btnFit').setAttribute('aria-label', 'Ajuste da imagem: ' + fits[fitIdx][1]);
  };

  function isFull() { return !!(document.fullscreenElement || document.webkitFullscreenElement); }
  function toggleFullscreen() {
    var el = $('stage');
    if (isFull()) {
      (document.exitFullscreen || document.webkitExitFullscreen).call(document);
    } else if (el.requestFullscreen) {
      el.requestFullscreen().then(function () {
        // On phones, turn sideways for a landscape screen.
        var v = $('video');
        var wide = (v.videoWidth || 16) >= (v.videoHeight || 9);
        if (wide && window.screen && screen.orientation && screen.orientation.lock) screen.orientation.lock('landscape').catch(function () {});
      }).catch(function () {});
    } else if ($('video').webkitEnterFullscreen) {
      $('video').webkitEnterFullscreen(); // iPhone
    }
  }
  function onFullChange() { setBtn('btnFull', isFull(), isFull() ? 'Sair da tela cheia' : 'Tela cheia', 'lblFull'); }
  document.addEventListener('fullscreenchange', onFullChange);
  document.addEventListener('webkitfullscreenchange', onFullChange);
  $('btnFull').onclick = toggleFullscreen;
  $('stage').addEventListener('dblclick', toggleFullscreen);

  function toggleStats(force) {
    var on = $('stats').classList.toggle('hidden', force === undefined ? undefined : !force) === false;
    setBtn('btnStats', on);
  }
  $('btnStats').onclick = function () { toggleStats(); };

  function soundLabel() {
    var v = $('video');
    setBtn('btnSound', !v.muted, v.muted ? 'Som desligado' : 'Som ligado', 'lblSound');
  }
  $('btnSound').onclick = function () {
    var v = $('video');
    v.muted = !v.muted;
    if (!v.muted) { v.play().catch(function () {}); $('btnUnmute').classList.add('hidden'); }
    soundLabel();
  };
  $('btnUnmute').onclick = function () {
    var v = $('video');
    v.muted = false;
    v.play().catch(function () {});
    $('btnUnmute').classList.add('hidden');
    soundLabel();
  };
  document.addEventListener('keydown', function (e) {
    if (e.target && /INPUT|TEXTAREA/.test(e.target.tagName)) return;
    if (e.ctrlKey || e.metaKey || e.altKey) return;
    var k = (e.key || '').toLowerCase();
    if (k === 'f') toggleFullscreen();
    else if (k === 's') toggleStats();
    else if (k === 'm' && !$('btnSound').classList.contains('hidden')) $('btnSound').click();
    else if (k === 'escape') toggleStats(false);
  });

  // Keep a phone's screen awake while the picture is playing.
  var wakeLock = null;
  function keepAwake(on) {
    if (on && !wakeLock && navigator.wakeLock && document.visibilityState !== 'hidden') {
      navigator.wakeLock.request('screen').then(function (l) {
        wakeLock = l;
        l.addEventListener('release', function () { wakeLock = null; });
      }).catch(function () {});
    } else if (!on && wakeLock) {
      wakeLock.release().catch(function () {});
      wakeLock = null;
    }
  }
  var playing = false;
  function setPlaying(on) { playing = on; keepAwake(on); }
  document.addEventListener('visibilitychange', function () { if (playing) keepAwake(true); });

  function setTitle() {
    var live = !!(hostSettings && hostSettings.live);
    var t = 'Assistir tela';
    if (live) t = 'Ao vivo' + (hostSettings.width ? ' · ' + hostSettings.width + '×' + hostSettings.height : '');
    if (mode === 'jpeg') t += ' · modo reserva';
    $('title').textContent = t;
    $('titleChip').classList.toggle('live', live);
    document.title = live ? 'Ao vivo · Assistir tela' : 'Assistir tela';
  }

  // Small badge with the estimated delay, coloured by how it feels.
  function setQuality(latencyMs, text) {
    var q = $('quality');
    q.classList.remove('good', 'fair', 'poor', 'hidden');
    if (text) { q.textContent = text; return; }
    if (latencyMs == null) { q.classList.add('hidden'); return; }
    q.classList.add(latencyMs < 120 ? 'good' : latencyMs < 250 ? 'fair' : 'poor');
    q.textContent = 'Atraso ~' + Math.round(latencyMs) + ' ms';
  }

  // ---------- video output ----------
  function showVideo() {
    $('video').classList.remove('hidden');
    $('canvas').classList.add('hidden');
  }
  function showCanvas() {
    $('canvas').classList.remove('hidden');
    $('video').classList.add('hidden');
  }

  // ---------- WebRTC (receiving side) ----------
  function closePc() {
    clearTimeout(rtcTimer);
    setPlaying(false);
    setQuality(null);
    if (pc) { pc.ontrack = null; pc.onconnectionstatechange = null; pc.close(); }
    pc = null;
    pendingCandidates = [];
  }

  function newPc(onCandidate) {
    closePc();
    var p = new RTCPeerConnection({ iceServers: iceServers, bundlePolicy: 'max-bundle' });
    p.ontrack = function (e) {
      // Ask the browser to play frames as soon as they arrive (lowest delay).
      try { if ('jitterBufferTarget' in e.receiver) e.receiver.jitterBufferTarget = 0; } catch (err) { /* ignore */ }
      try { if ('playoutDelayHint' in e.receiver) e.receiver.playoutDelayHint = 0; } catch (err) { /* ignore */ }
      var v = $('video');
      if (v.srcObject !== e.streams[0]) v.srcObject = e.streams[0] || new MediaStream([e.track]);
      if (e.track.kind === 'audio') { $('btnSound').classList.remove('hidden'); soundLabel(); }
      v.play().catch(function () {
        // Autoplay with sound blocked: play muted and offer a button.
        v.muted = true;
        v.play().catch(function () {});
        if (e.track.kind === 'audio' || (v.srcObject && v.srcObject.getAudioTracks().length)) $('btnUnmute').classList.remove('hidden');
        soundLabel();
      });
    };
    if (onCandidate) {
      p.onicecandidate = function (e) { if (e.candidate) onCandidate(e.candidate.toJSON()); };
    }
    p.onconnectionstatechange = function () {
      if (p !== pc) return;
      var s = p.connectionState;
      if (s === 'connected') {
        clearTimeout(rtcTimer);
        rtcFails = 0;
        p.wasConnected = true;
        showVideo();
        show(null);
        setPlaying(true);
      } else if (s === 'failed') {
        // 'disconnected' can still recover by itself; 'failed' cannot.
        onRtcFailed(p.wasConnected ? 'dropped' : 'failed');
      }
    };
    pc = p;
    return p;
  }

  var REASONS = {
    timeout: 'a conexão direta não conectou em ' + RTC_TIMEOUT_MS / 1000 + ' s',
    failed: 'as duas redes não conseguiram se ligar direto (firewall, rede de empresa ou 4G)',
    dropped: 'a conexão direta caiu e não voltou',
    error: 'o navegador recusou a conexão direta',
  };

  function onRtcFailed(why) {
    closePc();
    if (isServer && mode === 'rtc') {
      rtcFails++;
      if (rtcFails < RTC_TRIES) {
        // Try once more with a fresh offer before giving up on the direct path.
        wait('Reconectando…', 'Motivo: ' + REASONS[why] + '. Tentando a conexão direta de novo (' + (rtcFails + 1) + 'ª tentativa).');
        send({ t: 'want-offer' });
        return;
      }
      switchToJpeg(REASONS[why] + ', ' + RTC_TRIES + ' vezes seguidas');
    } else if (!isServer) fail('A conexão direta falhou', 'As duas redes não conseguiram se conectar direto. Peça um novo convite ou tente pelo link, se o anfitrião tiver aberto a porta.');
  }

  function handleSignal(data) {
    if (mode !== 'rtc') return;
    if (data.sdp && data.sdp.type === 'offer') {
      var p = newPc(function (c) { send({ t: 'signal', data: { candidate: c } }); });
      wait('Conectando…', 'Conexão direta com o PC do anfitrião.');
      rtcTimer = setTimeout(function () {
        if (pc === p && p.connectionState !== 'connected') onRtcFailed('timeout');
      }, RTC_TIMEOUT_MS);
      p.setRemoteDescription(data.sdp).then(function () {
        pendingCandidates.splice(0).forEach(function (c) { p.addIceCandidate(c).catch(function () {}); });
        return p.createAnswer();
      }).then(function (ans) {
        return p.setLocalDescription(ans);
      }).then(function () {
        send({ t: 'signal', data: { sdp: { type: p.localDescription.type, sdp: p.localDescription.sdp } } });
      }).catch(function (e) {
        console.warn(e);
        onRtcFailed('error');
      });
    } else if (data.candidate && pc) {
      if (pc.remoteDescription) pc.addIceCandidate(data.candidate).catch(function () {});
      else pendingCandidates.push(data.candidate);
    }
  }

  // ---------- backup mode: JPEG frames over the WebSocket ----------
  var jpegBusy = false;
  var jpegNext = null;
  var jpegFrames = 0;
  var jpegBytes = 0;

  // Backup mode: entered only after the direct connection failed RTC_TRIES times.
  var jpegReason = '';
  function switchToJpeg(reason) {
    closePc();
    mode = 'jpeg';
    jpegReason = reason || jpegReason;
    send({ t: 'mode', mode: 'jpeg', reason: jpegReason });
    showCanvas();
    $('btnMode').classList.remove('hidden');
    wait('Usando o modo reserva…', 'Motivo: ' + jpegReason + '. A imagem agora vem pelo servidor do anfitrião: menos quadros por segundo e sem som. Use "Conexão direta" para tentar de novo.');
    $('modeNote').textContent = 'Modo reserva (menos FPS, sem som): ' + jpegReason;
    $('modeNote').classList.remove('hidden');
    setTitle();
    setQuality(null);
  }

  function switchToRtc() {
    mode = 'rtc';
    rtcFails = 0;
    $('modeNote').classList.add('hidden');
    $('btnMode').classList.add('hidden');
    send({ t: 'mode', mode: 'rtc' });
    wait('Conectando…', 'Tentando conexão direta de novo.');
    setTitle();
  }
  $('btnMode').onclick = function () { if (mode === 'jpeg') switchToRtc(); };

  function onJpeg(buf) {
    if (mode !== 'jpeg') return;
    jpegFrames++;
    jpegBytes += buf.byteLength;
    if (jpegBusy) { jpegNext = buf; return; } // keep only the newest frame
    drawJpeg(buf);
  }

  function drawJpeg(buf) {
    jpegBusy = true;
    var blob = new Blob([buf], { type: 'image/jpeg' });
    var done = function () {
      jpegBusy = false;
      if (jpegNext) { var n = jpegNext; jpegNext = null; drawJpeg(n); }
    };
    var draw = function (img, w, h) {
      var c = $('canvas');
      if (c.width !== w || c.height !== h) { c.width = w; c.height = h; }
      c.getContext('2d').drawImage(img, 0, 0);
      if (!$('ovWait').classList.contains('hidden')) { show(null); setPlaying(true); }
    };
    if (window.createImageBitmap) {
      createImageBitmap(blob).then(function (bmp) { draw(bmp, bmp.width, bmp.height); bmp.close(); done(); }, done);
    } else {
      var img = new Image();
      var url = URL.createObjectURL(blob);
      img.onload = function () { draw(img, img.naturalWidth, img.naturalHeight); URL.revokeObjectURL(url); done(); };
      img.onerror = function () { URL.revokeObjectURL(url); done(); };
      img.src = url;
    }
  }

  // ---------- server connection ----------
  function send(obj) {
    if (ws && ws.readyState === 1) ws.send(JSON.stringify(obj));
  }

  function connectServer() {
    if (fatal) return;
    var proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
    var url = proto + '//' + location.host + '/ws?role=viewer&k=' + encodeURIComponent(key) + '&name=' + encodeURIComponent(myName);
    wait('Conectando ao PC do anfitrião…');
    ws = new WebSocket(url);
    ws.binaryType = 'arraybuffer';
    ws.onmessage = function (ev) {
      if (typeof ev.data !== 'string') { onJpeg(ev.data); return; }
      var m;
      try { m = JSON.parse(ev.data); } catch (e) { return; }
      onServer(m);
    };
    ws.onclose = function () {
      closePc();
      if (fatal) return;
      wait('Conexão perdida', 'Tentando de novo…');
      setTimeout(connectServer, 2000);
    };
  }

  function onServer(m) {
    switch (m.t) {
      case 'welcome':
        iceServers = m.iceServers || [];
        hostSettings = m.settings;
        setTitle();
        if (mode === 'jpeg') send({ t: 'mode', mode: 'jpeg', reason: jpegReason });
        if (!m.hostOnline) wait('O anfitrião ainda não abriu a página de compartilhar.', 'Assim que ele abrir, a tela aparece aqui.');
        else if (!hostSettings || !hostSettings.live) wait('Aguardando o anfitrião escolher a tela…');
        else wait('Conectando…');
        break;
      case 'host-online':
        if (mode === 'jpeg') send({ t: 'mode', mode: 'jpeg', reason: jpegReason });
        wait('Aguardando o anfitrião escolher a tela…');
        break;
      case 'host-offline':
        closePc();
        wait('O anfitrião fechou a página de compartilhar.', 'Aguardando ele voltar…');
        break;
      case 'stopped':
        closePc();
        wait('O compartilhamento foi pausado.', 'Aguardando o anfitrião começar de novo…');
        break;
      case 'settings':
        hostSettings = m.settings;
        setTitle();
        if (hostSettings && hostSettings.live && mode === 'jpeg') send({ t: 'mode', mode: 'jpeg', reason: jpegReason });
        break;
      case 'signal': handleSignal(m.data); break;
      case 'error':
        fatal = m.code === 'bad-key' || m.code === 'kicked' || m.code === 'full';
        var texts = {
          'bad-key': 'O link está incompleto ou a chave mudou. Peça o link de novo (ele muda quando o anfitrião reinicia o programa).',
          kicked: 'O anfitrião removeu você da sala.',
          full: 'A sala está cheia.',
        };
        fail('Não foi possível entrar', texts[m.code] || m.message || '', m.code === 'full');
        break;
      default: break;
    }
  }

  // ---------- invite-code mode ----------
  function waitForIceGathering(p, ms) {
    if (p.iceGatheringState === 'complete') return Promise.resolve();
    return new Promise(function (resolve) {
      var t = setTimeout(resolve, ms);
      p.addEventListener('icegatheringstatechange', function () {
        if (p.iceGatheringState === 'complete') { clearTimeout(t); resolve(); }
      });
    });
  }

  function makeAnswer() {
    var code = $('offerCode').value.trim();
    $('offerErr').textContent = '';
    if (!code) { $('offerErr').textContent = 'Cole o código de convite primeiro.'; return; }
    $('btnMakeAnswer').disabled = true;
    window.Invite.decode(code).then(function (obj) {
      if (obj.kind !== 'offer') throw new Error('Este é um código de resposta. Cole o código de convite (começa com TELA1-).');
      iceServers = obj.ice || [{ urls: 'stun:stun.l.google.com:19302' }];
      var p = newPc(null);
      return p.setRemoteDescription({ type: 'offer', sdp: obj.sdp })
        .then(function () { return p.createAnswer(); })
        .then(function (a) { return p.setLocalDescription(a); })
        .then(function () { return waitForIceGathering(p, 5000); })
        .then(function () { return window.Invite.encodeAnswer(p.localDescription.sdp); })
        .then(function (ans) {
          $('answerOut').value = ans;
          $('codeStep1').classList.add('hidden');
          $('codeStep2').classList.remove('hidden');
          // The host has a few minutes to paste the answer.
          setTimeout(function () {
            if (pc === p && p.connectionState !== 'connected') {
              fail('Tempo esgotado', 'A resposta não foi colada a tempo. Peça um convite novo.');
            }
          }, 5 * 60 * 1000);
        });
    }).catch(function (e) {
      $('offerErr').textContent = e.message;
      $('btnMakeAnswer').disabled = false;
    });
  }
  $('btnMakeAnswer').onclick = makeAnswer;
  $('btnCopyAnswer').onclick = function () {
    var t = $('answerOut');
    t.select();
    (navigator.clipboard ? navigator.clipboard.writeText(t.value) : Promise.reject()).catch(function () { document.execCommand('copy'); });
    $('btnCopyAnswer').textContent = 'Copiado';
    setTimeout(function () { $('btnCopyAnswer').textContent = 'Copiar resposta'; }, 1400);
  };

  // ---------- stats ----------
  var last = { bytes: 0, ts: 0, frames: 0 };
  function fmt(n, d) { return n == null || isNaN(n) ? '–' : n.toFixed(d || 0).replace('.', ','); }
  function renderStats(rows) {
    var box = $('stats');
    box.textContent = '';
    rows.forEach(function (r) {
      var row = document.createElement('div');
      row.className = 'row';
      var a = document.createElement('span');
      var b = document.createElement('span');
      a.textContent = r[0];
      b.textContent = r[1];
      row.appendChild(a);
      row.appendChild(b);
      box.appendChild(row);
    });
  }

  function collectStats() {
    if (mode === 'jpeg') {
      var s = { fps: jpegFrames, kbps: Math.round(jpegBytes * 8 / 1000), path: 'reserva' };
      jpegFrames = 0; jpegBytes = 0;
      var c = $('canvas');
      renderStats([
        ['Caminho', 'modo reserva (pelo PC do anfitrião)'],
        ['Imagem', c.width + '×' + c.height],
        ['Quadros', s.fps + ' FPS'],
        ['Dados', fmt(s.kbps / 1000, 1) + ' Mbps'],
      ]);
      send({ t: 'stats', stats: s });
      return;
    }
    if (!pc || pc.connectionState !== 'connected') return;
    pc.getStats().then(function (rep) {
      var inb = null;
      var pair = null;
      var cands = {};
      rep.forEach(function (r) {
        if (r.type === 'inbound-rtp' && r.kind === 'video') inb = r;
        if (r.type === 'candidate-pair' && r.nominated && r.state === 'succeeded') pair = r;
        if (r.type === 'local-candidate' || r.type === 'remote-candidate') cands[r.id] = r;
      });
      if (!inb) return;
      var dt = last.ts ? (inb.timestamp - last.ts) : 0;
      var kbps = dt ? (inb.bytesReceived - last.bytes) * 8 / dt : 0;
      last = { bytes: inb.bytesReceived, ts: inb.timestamp };
      var jitterMs = inb.jitterBufferEmittedCount ? inb.jitterBufferDelay / inb.jitterBufferEmittedCount * 1000 : null;
      var decodeMs = inb.framesDecoded ? inb.totalDecodeTime / inb.framesDecoded * 1000 : null;
      var rttMs = pair && pair.currentRoundTripTime != null ? pair.currentRoundTripTime * 1000 : null;
      var lc = pair && cands[pair.localCandidateId];
      var rc = pair && cands[pair.remoteCandidateId];
      var path = '–';
      if (lc && rc) {
        if (lc.candidateType === 'relay' || rc.candidateType === 'relay') path = 'via servidor TURN';
        else if (lc.candidateType === 'host' && rc.candidateType === 'host') path = 'direto (rede local)';
        else path = 'direto (internet)';
      }
      var fps = inb.framesPerSecond;
      // Network half-trip + jitter buffer + decode + about one frame for capture/encode.
      var latency = (rttMs != null && jitterMs != null) ? rttMs / 2 + jitterMs + (decodeMs || 0) + (fps ? 1000 / fps : 0) : null;
      renderStats([
        ['Caminho', path],
        ['Imagem', fmt(inb.frameWidth) + '×' + fmt(inb.frameHeight)],
        ['Quadros', fmt(fps) + ' FPS'],
        ['Dados', fmt(kbps / 1000, 1) + ' Mbps'],
        ['Ping', fmt(rttMs) + ' ms'],
        ['Buffer', fmt(jitterMs) + ' ms'],
        ['Decodificação', fmt(decodeMs, 1) + ' ms'],
        ['Atraso estimado', '~' + fmt(latency) + ' ms'],
        ['Pacotes perdidos', fmt(inb.packetsLost)],
      ]);
      setQuality(latency);
      send({ t: 'stats', stats: { fps: fps, kbps: Math.round(kbps), rttMs: rttMs != null ? Math.round(rttMs) : null, latencyMs: latency != null ? Math.round(latency) : null, path: path } });
    }).catch(function () {});
  }
  setInterval(collectStats, 1000);

  // ---------- start ----------
  try { myName = localStorage.getItem('tela.name') || ''; } catch (e) { /* file:// may block storage */ }
  $('name').value = myName;
  function saveName(v) {
    myName = (v || '').trim().slice(0, 40);
    try { localStorage.setItem('tela.name', myName); } catch (e) { /* ignore */ }
  }

  if (!window.RTCPeerConnection) {
    fail('Navegador sem suporte', 'Este navegador não suporta vídeo em tempo real. Use Chrome, Edge, Firefox ou Safari atualizados.', false);
  } else if (isServer) {
    show('ovJoin');
    $('btnJoin').onclick = function () {
      saveName($('name').value);
      // This click counts as permission to play sound.
      var v = $('video');
      v.muted = false;
      v.play().catch(function () {});
      connectServer();
    };
    $('name').addEventListener('keydown', function (e) { if (e.key === 'Enter') $('btnJoin').click(); });
  } else {
    show('ovCode');
  }
  $('btnRetry').onclick = function () { location.reload(); };
  poke();
})();
