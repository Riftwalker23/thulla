/* Live voice and video chat. Sound and pictures go directly between players'
   browsers (WebRTC); the game server only passes the connection details along. */
(function () {
  'use strict';

  // Small pictures: every player sends their camera to every other player.
  const CAMERA = { width: { ideal: 320 }, height: { ideal: 240 }, frameRate: { ideal: 15, max: 20 }, facingMode: 'user' };
  const VIDEO_BITRATE = 150000;
  const LOUD = 0.025;        // sound level (0 to 1) that counts as speaking
  const HOLD = 500;          // ms the highlight stays on through short pauses

  window.createVoice = function createVoice({ send, notify, iceServers, onChange, onSpeaking }) {
    let mic = null;          // our microphone stream while in the call
    let cam = null;          // our camera stream while the camera is on
    let cameraStarting = false;
    let muted = false;
    let starting = false;
    let announcedAt = 0;
    let myPeer = null;
    let room = null;
    const links = new Map(); // peer id -> { pc, audio, video: transceiver, waiting: ICE candidates }
    const videos = new Map(); // peer id (or 'me') -> <video>, reused across redraws
    let queue = Promise.resolve();

    function videoFor(key) {
      let video = videos.get(key);
      if (!video) {
        video = document.createElement('video');
        video.className = key === 'me' ? 'cam mirror' : 'cam';
        video.autoplay = true;
        video.muted = true;          // sound comes from the <audio> element
        video.playsInline = true;
        videos.set(key, video);
      }
      return video;
    }

    const cameraTrack = () => (cam ? cam.getVideoTracks()[0] : null);

    function limitBitrate(sender) {
      const settings = sender.getParameters();
      if (!settings.encodings || !settings.encodings.length) return;
      settings.encodings[0].maxBitrate = VIDEO_BITRATE;
      sender.setParameters(settings).catch((e) => console.warn('Could not limit video quality:', e.message));
    }

    /* ---------- who is speaking ---------- */

    let meterContext = null;
    let meterTimer = null;
    const meters = new Map(); // peer id (or 'me') -> { source, analyser, samples, until }
    let loud = '';

    function listen(key, stream) {
      unlisten(key);
      if (!meterContext) return;
      const source = meterContext.createMediaStreamSource(stream);
      const analyser = meterContext.createAnalyser();
      analyser.fftSize = 512;
      source.connect(analyser);   // measured only, never played back
      meters.set(key, { source, analyser, samples: new Float32Array(analyser.fftSize), until: 0 });
    }

    function unlisten(key) {
      const meter = meters.get(key);
      if (!meter) return;
      meters.delete(key);
      meter.source.disconnect();
    }

    function measure() {
      const now = Date.now();
      const speakers = [];
      for (const [key, meter] of meters) {
        meter.analyser.getFloatTimeDomainData(meter.samples);
        let sum = 0;
        for (const value of meter.samples) sum += value * value;
        const silenced = key === 'me' && muted;
        if (!silenced && Math.sqrt(sum / meter.samples.length) > LOUD) meter.until = now + HOLD;
        if (!silenced && meter.until > now) speakers.push(key === 'me' ? myPeer : key);
      }
      const next = speakers.sort().join(' ');
      if (next === loud) return;
      loud = next;
      onSpeaking(new Set(speakers));
    }

    function startMeters() {
      const Context = window.AudioContext || window.webkitAudioContext;
      if (!Context) return;
      if (!meterContext) meterContext = new Context();
      meterContext.resume();
      listen('me', mic);
      clearInterval(meterTimer);
      meterTimer = setInterval(measure, 150);
    }

    function stopMeters() {
      clearInterval(meterTimer);
      for (const key of [...meters.keys()]) unlisten(key);
      loud = '';
      onSpeaking(new Set());
    }

    /* ---------- connections ---------- */

    // One at a time, so an offer always arrives before its network candidates.
    function signal(to, data) {
      queue = queue.then(() => send('signal', { to, data })).catch(() => {});
    }

    function drop(peer) {
      const link = links.get(peer);
      if (!link) return;
      links.delete(peer);
      link.pc.close();
      link.audio.remove();
      unlisten(peer);
      if (videos.has(peer)) videos.get(peer).srcObject = null;
    }

    function open(peer, calling) {
      drop(peer);
      const pc = new RTCPeerConnection({ iceServers: iceServers() });
      const audio = document.createElement('audio');
      audio.autoplay = true;
      document.body.append(audio);
      const link = { pc, audio, video: null, waiting: [] };
      links.set(peer, link);
      for (const track of mic.getTracks()) pc.addTrack(track, mic);
      // A video line is always agreed on, so the camera can be switched on later
      // without setting the call up again.
      if (calling) link.video = pc.addTransceiver(cameraTrack() || 'video', { direction: 'sendrecv' });
      pc.onicecandidate = (e) => { if (e.candidate) signal(peer, { candidate: e.candidate.toJSON() }); };
      pc.ontrack = (e) => {
        const stream = new MediaStream([e.track]);
        if (e.track.kind === 'video') {
          const video = videoFor(peer);
          video.srcObject = stream;
          video.play().catch(() => {});
          return;
        }
        audio.srcObject = stream;
        audio.play().catch(() => notify('Tap anywhere to hear your friends.'));
        listen(peer, stream);
      };
      pc.onconnectionstatechange = () => {
        if (pc.connectionState === 'connected' && link.video) limitBitrate(link.video.sender);
        if (pc.connectionState !== 'failed' || links.get(peer) !== link) return;
        notify('Voice could not connect to one player. Their network or yours may be blocking it.');
        // Keep the entry for a while so we do not retry in a tight loop.
        setTimeout(() => {
          if (links.get(peer) !== link) return;
          drop(peer);
          sync(room);
        }, 8000);
      };
      return link;
    }

    async function call(peer) {
      const { pc } = open(peer, true);
      await pc.setLocalDescription(await pc.createOffer());
      signal(peer, { description: pc.localDescription.toJSON() });
    }

    async function receive(from, data) {
      if (!mic) return;
      try {
        if (data.description && data.description.type === 'offer') {
          const link = open(from, false);
          await link.pc.setRemoteDescription(data.description);
          link.video = link.pc.getTransceivers().find((t) => t.receiver.track.kind === 'video') || null;
          if (link.video) {
            link.video.direction = 'sendrecv';
            await link.video.sender.replaceTrack(cameraTrack());
          }
          for (const c of link.waiting.splice(0)) await link.pc.addIceCandidate(c);
          await link.pc.setLocalDescription(await link.pc.createAnswer());
          signal(from, { description: link.pc.localDescription.toJSON() });
          return;
        }
        const link = links.get(from);
        if (!link) return;
        if (data.description) {
          await link.pc.setRemoteDescription(data.description);
          for (const c of link.waiting.splice(0)) await link.pc.addIceCandidate(c);
        } else if (data.candidate) {
          if (link.pc.remoteDescription) await link.pc.addIceCandidate(data.candidate);
          else link.waiting.push(data.candidate);
        }
      } catch (e) {
        console.warn('Voice setup problem:', e.message);
      }
    }

    // Incoming messages are handled in the order they arrived.
    let incoming = Promise.resolve();
    function onSignal(from, data) {
      incoming = incoming.then(() => receive(from, data));
    }

    /* Called whenever the room changes: connect to newcomers, drop leavers. */
    function sync(next) {
      room = next;
      if (!room) return stop();
      if (myPeer && myPeer !== room.yourPeer) for (const peer of [...links.keys()]) drop(peer);
      myPeer = room.yourPeer;
      if (!mic) return;

      // After a reconnect the server has forgotten we were talking, so say so again.
      const mine = room.seats[room.you];
      if (mine && !mine.voice) {
        // No calls until the server knows we are in voice, or it would discard them.
        if (Date.now() - announcedAt > 3000) {
          announcedAt = Date.now();
          for (const peer of [...links.keys()]) drop(peer);
          announce();
        }
        return;
      }

      const talking = new Set(room.seats.filter((s, i) => i !== room.you && s.voice).map((s) => s.peer));
      for (const peer of [...links.keys()]) if (!talking.has(peer)) drop(peer);
      // Of each pair, exactly one side places the call.
      for (const peer of talking) {
        if (!links.has(peer) && myPeer < peer) call(peer).catch((e) => console.warn('Voice call failed:', e.message));
      }
    }

    // Tells the server (and so everyone) that we are in the call.
    function announce() {
      announcedAt = Date.now();
      return send('voice', { on: true, camera: Boolean(cam) });
    }

    function sendCamera() {
      for (const link of links.values()) {
        if (!link.video) continue;
        link.video.sender.replaceTrack(cameraTrack())
          .then(() => limitBitrate(link.video.sender))
          .catch((e) => console.warn('Could not send video:', e.message));
      }
    }

    function stopCamera() {
      if (cam) cam.getTracks().forEach((t) => t.stop());   // turns the camera light off
      cam = null;
      if (videos.has('me')) videos.get('me').srcObject = null;
      sendCamera();
    }

    async function toggleCamera() {
      if (!mic || cameraStarting) return;
      if (cam) {
        stopCamera();
        announce();
        return onChange();
      }
      cameraStarting = true;
      try {
        const stream = await navigator.mediaDevices.getUserMedia({ video: CAMERA });
        if (!mic) {
          stream.getTracks().forEach((t) => t.stop());
          return;
        }
        cam = stream;
        videoFor('me').srcObject = cam;
        // The browser or the system can switch the camera off on its own.
        cameraTrack().addEventListener('ended', () => { if (cam === stream) toggleCamera(); });
        sendCamera();
        await announce();
        onChange();
      } catch (e) {
        notify('Could not use your camera. Allow camera access for this site and check nothing else is using it.');
      } finally {
        cameraStarting = false;
      }
    }

    async function start() {
      if (mic || starting) return;
      if (!navigator.mediaDevices || !window.RTCPeerConnection) return notify('This browser does not support voice chat.');
      starting = true;
      try {
        const stream = await navigator.mediaDevices.getUserMedia({
          audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
        });
        if (!room) {
          stream.getTracks().forEach((t) => t.stop());
          return;
        }
        mic = stream;
        muted = false;
        startMeters();
        await announce();
        onChange();
      } catch (e) {
        notify('Could not use your microphone. Allow microphone access for this site and try again.');
      } finally {
        starting = false;
      }
    }

    function stop() {
      stopCamera();
      stopMeters();
      for (const peer of [...links.keys()]) drop(peer);
      if (mic) mic.getTracks().forEach((t) => t.stop());   // turns the mic light off
      mic = null;
      muted = false;
      onChange();
    }

    return {
      sync,
      onSignal,
      start,
      leave() {
        stop();
        send('voice', { on: false });
      },
      toggleCamera,
      videoFor,
      get camera() { return Boolean(cam); },
      toggleMute() {
        muted = !muted;
        if (mic) mic.getAudioTracks().forEach((t) => { t.enabled = !muted; });
        onChange();
      },
      stop,
      get active() { return Boolean(mic); },
      get muted() { return muted; },
    };
  };

  // Some phones block sound until the next touch.
  document.addEventListener('pointerdown', () => {
    for (const audio of document.querySelectorAll('audio')) if (audio.srcObject && audio.paused) audio.play().catch(() => {});
  });
})();
