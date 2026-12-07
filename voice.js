/* Live voice chat. Audio goes directly between players' browsers (WebRTC);
   the game server only passes the connection details along. */
(function () {
  'use strict';

  window.createVoice = function createVoice({ send, notify, iceServers, onChange }) {
    let mic = null;          // our microphone stream while in voice chat
    let muted = false;
    let starting = false;
    let announcedAt = 0;
    let myPeer = null;
    let room = null;
    const links = new Map(); // peer id -> { pc, audio, waiting: ICE candidates }
    let queue = Promise.resolve();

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
    }

    function open(peer) {
      drop(peer);
      const pc = new RTCPeerConnection({ iceServers: iceServers() });
      const audio = document.createElement('audio');
      audio.autoplay = true;
      document.body.append(audio);
      const link = { pc, audio, waiting: [] };
      links.set(peer, link);
      for (const track of mic.getTracks()) pc.addTrack(track, mic);
      pc.onicecandidate = (e) => { if (e.candidate) signal(peer, { candidate: e.candidate.toJSON() }); };
      pc.ontrack = (e) => {
        audio.srcObject = e.streams[0];
        audio.play().catch(() => notify('Tap anywhere to hear your friends.'));
      };
      pc.onconnectionstatechange = () => {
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
      const { pc } = open(peer);
      await pc.setLocalDescription(await pc.createOffer());
      signal(peer, { description: pc.localDescription.toJSON() });
    }

    async function receive(from, data) {
      if (!mic) return;
      try {
        if (data.description && data.description.type === 'offer') {
          const link = open(from);
          await link.pc.setRemoteDescription(data.description);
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
          send('voice', { on: true });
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
        announcedAt = Date.now();
        await send('voice', { on: true });
        onChange();
      } catch (e) {
        notify('Could not use your microphone. Allow microphone access for this site and try again.');
      } finally {
        starting = false;
      }
    }

    function stop() {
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
