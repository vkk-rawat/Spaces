(() => {
  const app = document.querySelector('#app');
  const dialog = document.querySelector('#create-dialog');
  const form = document.querySelector('#create-form');
  const nameInput = document.querySelector('#room-name');
  const createError = document.querySelector('#create-error');
  const participantNameKey = 'chatrooms.displayName';
  const participantIdKey = 'chatrooms.participantId';
  const socket = io();

  let rooms = [];
  let currentRoomId = null;
  let roomReady = false;
  let sending = false;
  let joinGeneration = 0;
  const seenMessages = new Set();

  const roomPath = (id) => `/room/${encodeURIComponent(id)}`;
  const getDisplayName = () => (sessionStorage.getItem(participantNameKey) || '').trim();

  function newParticipantId() {
    if (crypto.randomUUID) return crypto.randomUUID();
    // randomUUID requires HTTPS, but getRandomValues also works on a local network.
    const bytes = crypto.getRandomValues(new Uint8Array(16));
    bytes[6] = (bytes[6] & 15) | 64;
    bytes[8] = (bytes[8] & 63) | 128;
    const hex = Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('');
    return [hex.slice(0, 8), hex.slice(8, 12), hex.slice(12, 16), hex.slice(16, 20), hex.slice(20)].join('-');
  }

  let participantId = sessionStorage.getItem(participantIdKey) || newParticipantId();
  sessionStorage.setItem(participantIdKey, participantId);
  // An opened or duplicated tab can inherit a copy of sessionStorage. Claim its ID
  // for this document so two open tabs never both render a message as their own.
  const identityReady = claimTabIdentity();
  function claimTabIdentity() {
    if (!navigator.locks) return Promise.resolve();
    return new Promise((resolve, reject) => {
      navigator.locks.request('chatrooms:' + participantId, { ifAvailable: true }, async lock => {
        if (!lock) {
          participantId = newParticipantId();
          sessionStorage.setItem(participantIdKey, participantId);
          return resolve(claimTabIdentity());
        }
        resolve();
        await new Promise(release => window.addEventListener('pagehide', release, { once: true }));
      }).catch(reject);
    });
  }

  function updateConnectionStatus() {
    const status = app.querySelector('#connection-status');
    const statusText = app.querySelector('#connection-copy');
    if (!status || !statusText) return;
    const offline = !socket.connected || (currentRoomId && !roomReady);
    status.classList.toggle('is-offline', offline);
    statusText.textContent = offline ? 'Reconnecting…' : 'Connected';
    const send = app.querySelector('#send-message');
    if (send) send.disabled = offline || sending || !app.querySelector('#message-input').value.trim();
  }

  function renderLobby() {
    app.innerHTML = `
      <header class="topbar">
        <div class="brand"><span class="brand-mark">&#10033;</span><span>Chat Rooms</span></div>
        <div class="status" id="connection-status"><span class="status-dot"></span><span id="connection-copy">Connected</span></div>
      </header>
      <section class="hero">
        <h1>Room lobby</h1>
      </section>
      <section class="identity-panel">
        <div class="field-wrap">
          <label for="display-name">Your display name</label>
          <input id="display-name" maxlength="32" autocomplete="nickname" placeholder="e.g. Alex">
          <p class="field-note">Saved just for this browser tab</p>
        </div>
        <button id="add-room" class="button button-dark" type="button">+ &nbsp;Add Chatroom</button>
      </section>
      <section aria-labelledby="rooms-title">
        <div class="section-head"><h2 id="rooms-title">Open rooms</h2><span class="room-count" id="room-count"></span></div>
        <div class="room-list" id="room-list"></div>
      </section>
      <p id="lobby-error" class="notice" role="status"></p>`;

    const displayInput = app.querySelector('#display-name');
    displayInput.value = sessionStorage.getItem(participantNameKey) || '';
    displayInput.addEventListener('input', () => {
      sessionStorage.setItem(participantNameKey, displayInput.value.slice(0, 32));
      const error = app.querySelector('#lobby-error');
      if (error) error.textContent = '';
    });
    app.querySelector('#add-room').addEventListener('click', () => {
      if (!requireDisplayName()) return;
      nameInput.value = '';
      createError.textContent = '';
      dialog.showModal();
      nameInput.focus();
    });
    renderRooms();
    updateConnectionStatus();
  }

  function requireDisplayName() {
    if (!getDisplayName()) {
      const input = app.querySelector('#display-name');
      input?.focus();
      const error = app.querySelector('#lobby-error');
      if (error) error.textContent = 'Add a display name before joining a room.';
      return false;
    }
    const error = app.querySelector('#lobby-error');
    if (error) error.textContent = '';
    return true;
  }

  function renderRooms() {
    const list = app.querySelector('#room-list');
    const count = app.querySelector('#room-count');
    if (!list || !count) return;
    count.textContent = `${rooms.length} ${rooms.length === 1 ? 'room' : 'rooms'}`;
    list.replaceChildren();
    if (!rooms.length) {
      const empty = document.createElement('div');
      empty.className = 'empty-state';
      empty.innerHTML = '<div class="empty-orbit">&#10033;</div><p>No rooms yet. Create the first one.</p>';
      list.append(empty);
      return;
    }
    for (const room of rooms) {
      const card = document.createElement('article');
      card.className = 'room-card';
      const main = document.createElement('div');
      main.className = 'room-main';
      const icon = document.createElement('span');
      icon.className = 'room-icon';
      icon.textContent = '\u263b';
      const info = document.createElement('div');
      const title = document.createElement('p');
      title.className = 'room-name';
      title.textContent = room.name;
      info.append(title);
      main.append(icon, info);
      const button = document.createElement('button');
      button.className = 'button button-quiet';
      button.type = 'button';
      button.textContent = 'Start Chat';
      button.addEventListener('click', () => {
        if (requireDisplayName()) location.href = roomPath(room.id);
      });
      card.append(main, button);
      list.append(card);
    }
  }

  async function loadRooms() {
    try {
      const response = await fetch('/api/rooms');
      if (!response.ok) throw new Error('Could not load rooms. Refresh to try again.');
      const fetched = await response.json();
      // A room-created event can arrive while the snapshot is in flight.
      const listedIds = new Set(fetched.map(room => room.id));
      rooms = rooms.filter(room => !listedIds.has(room.id)).concat(fetched);
      renderRooms();
    } catch (error) {
      const notice = app.querySelector('#lobby-error');
      if (notice) notice.textContent = error.message;
    }
  }

  function addMessage(message) {
    if (!currentRoomId || message.roomId !== currentRoomId || seenMessages.has(message.id)) return;
    seenMessages.add(message.id);
    const log = app.querySelector('#message-list');
    if (!log) return;
    app.querySelector('#empty-messages')?.remove();
    const article = document.createElement('article');
    article.className = `message${message.participantId === participantId ? ' message-mine' : ''}`;
    article.dataset.messageId = message.id;
    article.dataset.sequence = message.sequence;
    const metadata = document.createElement('div');
    metadata.className = 'message-meta';
    const sender = document.createElement('strong');
    sender.className = 'message-sender';
    sender.textContent = message.sender;
    const time = document.createElement('time');
    time.dateTime = message.createdAt;
    time.textContent = new Date(message.createdAt).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
    const body = document.createElement('p');
    body.className = 'message-text';
    body.textContent = message.text;
    metadata.append(sender, time);
    article.append(metadata, body);
    // Live delivery can overlap a join snapshot. Keep the server's insert order.
    let next = null;
    for (let item = log.lastElementChild; item && Number(item.dataset.sequence) > message.sequence; item = item.previousElementSibling) {
      next = item;
    }
    log.insertBefore(article, next);
    log.scrollTop = log.scrollHeight;
  }

  function showEmptyMessages() {
    const log = app.querySelector('#message-list');
    if (!log || log.childElementCount) return;
    const empty = document.createElement('div');
    empty.id = 'empty-messages';
    empty.className = 'chat-empty';
    empty.textContent = 'No messages yet. Say hello.';
    log.append(empty);
  }

  async function joinCurrentRoom() {
    await identityReady;
    if (!currentRoomId || !getDisplayName() || !socket.connected) return;
    const requestedRoom = currentRoomId;
    const requestNumber = ++joinGeneration;
    roomReady = false;
    updateConnectionStatus();
    socket.timeout(6000).emit('room:join', {
      roomId: requestedRoom,
      displayName: getDisplayName(),
      participantId,
    }, (timeoutError, result) => {
      if (requestNumber !== joinGeneration || requestedRoom !== currentRoomId) return;
      if (timeoutError || !result?.ok) {
        const notice = app.querySelector('#room-error');
        if (notice) notice.textContent = result?.error || 'Connection is taking longer than expected.';
        updateConnectionStatus();
        if (timeoutError && socket.connected) {
          setTimeout(() => { if (requestNumber === joinGeneration) joinCurrentRoom(); }, 1000);
        }
        return;
      }
      for (const message of result.messages) addMessage(message);
      showEmptyMessages();
      roomReady = true;
      const notice = app.querySelector('#room-error');
      if (notice) notice.textContent = '';
      updateConnectionStatus();
    });
  }

  function sendMessage() {
    const textarea = app.querySelector('#message-input');
    const error = app.querySelector('#room-error');
    if (!textarea || !socket.connected || !roomReady || sending) return;
    const text = textarea.value;
    if (!text.trim()) {
      error.textContent = 'Write a message before sending.';
      textarea.focus();
      return;
    }
    if (text.length > 2000) {
      error.textContent = 'Messages can be up to 2,000 characters.';
      return;
    }
    error.textContent = '';
    sending = true;
    updateConnectionStatus();
    socket.timeout(6000).emit('message:send', { text }, (timeoutError, result) => {
      sending = false;
      if (timeoutError || !result?.ok) {
        error.textContent = result?.error || 'Delivery is unconfirmed. Check the conversation before resending.';
      } else {
        addMessage(result.message);
        if (textarea.value === text) textarea.value = '';
        textarea.focus();
      }
      updateConnectionStatus();
    });
  }

  async function leaveCurrentRoom() {
    const roomToLeave = currentRoomId;
    currentRoomId = null;
    roomReady = false;
    ++joinGeneration;
    updateConnectionStatus();
    if (roomToLeave && socket.connected) {
      await Promise.race([
        new Promise((resolve) => socket.timeout(500).emit('room:leave', resolve)),
        new Promise((resolve) => setTimeout(resolve, 550)),
      ]);
    }
  }

  async function copyInviteLink(button) {
    try {
      await navigator.clipboard.writeText(location.href);
    } catch {
      const fallback = document.createElement('textarea');
      fallback.value = location.href;
      fallback.setAttribute('readonly', '');
      fallback.style.position = 'fixed';
      fallback.style.opacity = '0';
      document.body.append(fallback);
      fallback.select();
      const copied = document.execCommand('copy');
      fallback.remove();
      if (!copied) throw new Error('Copy was blocked by the browser.');
    }
    button.textContent = 'Link copied';
    setTimeout(() => { if (button.isConnected) button.textContent = 'Copy invite link'; }, 1800);
  }

  function renderNamePrompt(room) {
    app.innerHTML = `
      <section class="join-prompt">
        <header class="brand"><span class="brand-mark">&#10033;</span><span>Chat Rooms</span></header>
        <div class="join-card">
          <div class="eyebrow">You have an invite</div>
          <h1 id="invite-room-title"></h1>
          <p class="hero-copy">Choose a display name to join this public chat room.</p>
          <form id="join-form">
            <label for="invite-name">Your display name</label>
            <input id="invite-name" maxlength="32" autocomplete="nickname" placeholder="e.g. Alex" required>
            <p id="join-error" class="form-error" aria-live="polite"></p>
            <button class="button button-dark" type="submit">Join room</button>
          </form>
          <a class="back-link" href="/">Back to lobby</a>
        </div>
      </section>`;
    app.querySelector('#invite-room-title').textContent = room.name;
    const input = app.querySelector('#invite-name');
    input.value = sessionStorage.getItem(participantNameKey) || '';
    app.querySelector('#join-form').addEventListener('submit', (event) => {
      event.preventDefault();
      const name = input.value.trim();
      if (!name || name.length > 32) {
        app.querySelector('#join-error').textContent = 'Display name must be between 1 and 32 characters.';
        return;
      }
      sessionStorage.setItem(participantNameKey, name);
      activateRoom(room);
    });
    input.focus();
  }

  function activateRoom(room) {
    currentRoomId = room.id;
    seenMessages.clear();
    roomReady = false;
    app.innerHTML = `
      <section class="room-page">
        <header class="room-header">
          <div class="room-heading"><div class="eyebrow">Chat room</div><h1 id="room-title"></h1></div>
          <div class="room-header-end">
            <div class="status" id="connection-status"><span class="status-dot"></span><span id="connection-copy">Connecting...</span></div>
            <div class="header-actions"><button id="copy-link" class="button button-outline" type="button">Copy invite link</button><button id="back-lobby" class="button button-quiet" type="button">Back to lobby</button></div>
          </div>
        </header>
        <div id="message-list" class="message-list" role="log" aria-live="polite" aria-relevant="additions"></div>
        <p id="room-error" class="room-error" role="status" aria-live="polite"></p>
        <form id="message-form" class="composer">
          <textarea id="message-input" rows="1" maxlength="2000" placeholder="Write a message... (Enter to send, Shift+Enter for a new line)" aria-label="Message"></textarea>
          <button id="send-message" class="button button-dark" type="submit" disabled>Send</button>
        </form>
      </section>`;
    app.querySelector('#room-title').textContent = room.name;
    app.querySelector('#copy-link').addEventListener('click', (event) => copyInviteLink(event.currentTarget).catch((error) => {
      app.querySelector('#room-error').textContent = error.message;
    }));
    app.querySelector('#back-lobby').addEventListener('click', async () => {
      await leaveCurrentRoom();
      location.href = '/';
    });
    app.querySelector('#message-form').addEventListener('submit', (event) => {
      event.preventDefault();
      sendMessage();
    });
    const textarea = app.querySelector('#message-input');
    textarea.addEventListener('keydown', (event) => {
      if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) {
        event.preventDefault();
        sendMessage();
      }
    });
    textarea.addEventListener('input', () => {
      updateConnectionStatus();
      if (textarea.value.length <= 2000) app.querySelector('#room-error').textContent = '';
    });
    updateConnectionStatus();
    if (socket.connected) joinCurrentRoom();
  }

  function showMissingRoom() {
    app.innerHTML = '<section class="not-found"><h1>Room not found</h1><p>Open the lobby to choose a room or create one.</p><a class="button button-dark" href="/">Back to lobby</a></section>';
  }

  async function renderRoomPage(id) {
    app.innerHTML = '<section class="not-found"><p class="eyebrow">Loading room</p><p>One moment...</p></section>';
    try {
      const response = await fetch(`/api/rooms/${encodeURIComponent(id)}`);
      if (response.status === 404) return showMissingRoom();
      if (!response.ok) throw new Error('Could not load this room.');
      const room = await response.json();
      if (getDisplayName()) activateRoom(room);
      else renderNamePrompt(room);
    } catch {
      app.innerHTML = '<section class="not-found"><h1>Could not load this room</h1><p>Check your connection, then refresh this page.</p><a class="button button-dark" href="/">Back to lobby</a></section>';
    }
  }

  socket.on('connect', () => {
    updateConnectionStatus();
    if (currentRoomId && getDisplayName()) joinCurrentRoom();
    else if (app.querySelector('#room-list')) loadRooms();
  });
  socket.on('disconnect', () => {
    ++joinGeneration;
    roomReady = false;
    updateConnectionStatus();
  });
  socket.on('message:new', addMessage);
  socket.on('rooms:created', (room) => {
    if (!rooms.some((item) => item.id === room.id)) rooms.unshift(room);
    renderRooms();
  });

  // Refresh the socket and tab identity when the browser restores a frozen page.
  window.addEventListener('pageshow', event => {
    if (event.persisted) location.reload();
  });

  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    const name = nameInput.value.trim();
    if (!name || name.length > 60) {
      createError.textContent = 'Choose a room name between 1 and 60 characters.';
      return;
    }
    const submit = form.querySelector('[type="submit"]');
    submit.disabled = true;
    createError.textContent = '';
    try {
      const response = await fetch('/api/rooms', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name }),
      });
      const result = await response.json();
      if (!response.ok) throw new Error(result.error || 'Could not create this room.');
      location.href = roomPath(result.id);
    } catch (error) {
      createError.textContent = error.message;
      submit.disabled = false;
    }
  });

  document.querySelector('#cancel-create').addEventListener('click', () => dialog.close());

  const roomMatch = location.pathname.match(/^\/room\/([^/]+)\/?$/);
  if (roomMatch) {
    try { renderRoomPage(decodeURIComponent(roomMatch[1])); }
    catch { showMissingRoom(); }
  } else if (location.pathname === '/room' || location.pathname.startsWith('/room/')) {
    showMissingRoom();
  } else {
    renderLobby();
    loadRooms();
  }
})();
