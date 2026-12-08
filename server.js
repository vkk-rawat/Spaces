const path = require('node:path');
const fs = require('node:fs');
const http = require('node:http');
const crypto = require('node:crypto');
const express = require('express');
const { Server: SocketServer } = require('socket.io');
const { DatabaseSync } = require('node:sqlite');

const DEFAULT_DB_PATH = path.join(__dirname, 'data', 'chatrooms.sqlite');
const MAX_ROOM_NAME_LENGTH = 60;
const MAX_DISPLAY_NAME_LENGTH = 32;
const MAX_MESSAGE_LENGTH = 2000;
const PARTICIPANT_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function createApplication({ databasePath = process.env.CHATROOMS_DB_PATH || DEFAULT_DB_PATH } = {}) {
  fs.mkdirSync(path.dirname(databasePath), { recursive: true });
  const db = new DatabaseSync(databasePath);
  db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;');
  db.exec(`
    CREATE TABLE IF NOT EXISTS rooms (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
    );
    CREATE TABLE IF NOT EXISTS messages (
      id TEXT PRIMARY KEY,
      room_id TEXT NOT NULL REFERENCES rooms(id) ON DELETE CASCADE,
      participant_id TEXT NOT NULL,
      sender TEXT NOT NULL,
      text TEXT NOT NULL,
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS messages_room ON messages(room_id);
  `);

  const app = express();
  app.use(express.json({ limit: '16kb' }));
  app.use(express.static(path.join(__dirname, 'public')));
  app.get(/^\/room(?:\/.*)?$/, (_req, res) => res.sendFile(path.join(__dirname, 'public', 'index.html')));

  const server = http.createServer(app);
  const io = new SocketServer(server);
  const listRooms = db.prepare('SELECT id, name, created_at AS createdAt FROM rooms ORDER BY rowid DESC');
  const findRoom = db.prepare('SELECT id, name, created_at AS createdAt FROM rooms WHERE id = ?');
  const saveRoom = db.prepare('INSERT INTO rooms (id, name) VALUES (?, ?)');
  const latestMessages = db.prepare(`
    SELECT * FROM
    (
      SELECT rowid AS sequence, id, room_id AS roomId, participant_id AS participantId,
             sender, text, created_at AS createdAt
      FROM messages WHERE room_id = ?
      ORDER BY rowid DESC LIMIT 100
    ) ORDER BY sequence ASC
  `);
  const saveMessage = db.prepare(`
    INSERT INTO messages (id, room_id, participant_id, sender, text, created_at)
    VALUES (?, ?, ?, ?, ?, ?)
  `);

  app.get('/api/rooms', (_req, res) => {
    res.json(listRooms.all());
  });

  app.get('/api/rooms/:id', (req, res) => {
    const room = findRoom.get(req.params.id);
    if (!room) return res.status(404).json({ error: 'Room not found' });
    res.json(room);
  });

  app.post('/api/rooms', (req, res) => {
    const name = typeof req.body?.name === 'string' ? req.body.name.trim() : '';
    if (!name || name.length > MAX_ROOM_NAME_LENGTH) {
      return res.status(400).json({ error: `Room name must be 1–${MAX_ROOM_NAME_LENGTH} characters.` });
    }

    const room = { id: crypto.randomUUID(), name };
    saveRoom.run(room.id, room.name);
    const created = findRoom.get(room.id);
    io.emit('rooms:created', created);
    res.status(201).json(created);
  });

  io.on('connection', (socket) => {
    socket.on('room:join', (payload, acknowledge) => {
      const ack = typeof acknowledge === 'function' ? acknowledge : () => {};
      const roomId = typeof payload?.roomId === 'string' ? payload.roomId : '';
      const displayName = typeof payload?.displayName === 'string' ? payload.displayName.trim() : '';
      const participantId = typeof payload?.participantId === 'string' ? payload.participantId : '';
      const room = findRoom.get(roomId);
      if (!room) return ack({ ok: false, error: 'Room not found' });
      if (!displayName || displayName.length > MAX_DISPLAY_NAME_LENGTH) {
        return ack({ ok: false, error: `Display name must be 1–${MAX_DISPLAY_NAME_LENGTH} characters.` });
      }
      if (!PARTICIPANT_ID_PATTERN.test(participantId)) {
        return ack({ ok: false, error: 'This tab has an invalid participant ID. Refresh to try again.' });
      }

      const messages = latestMessages.all(roomId);
      const previousRoom = socket.data.roomId;
      if (previousRoom && previousRoom !== roomId) socket.leave(`room:${previousRoom}`);
      // The single-server Socket.IO adapter joins immediately. Keep the history
      // snapshot, membership change, and acknowledgment together in this turn.
      socket.join(`room:${roomId}`);
      socket.data.roomId = roomId;
      socket.data.displayName = displayName;
      socket.data.participantId = participantId;
      ack({ ok: true, room, messages });
    });

    socket.on('room:leave', (acknowledge) => {
      const roomId = socket.data.roomId;
      if (roomId) socket.leave(`room:${roomId}`);
      socket.data.roomId = null;
      socket.data.displayName = null;
      socket.data.participantId = null;
      if (typeof acknowledge === 'function') acknowledge({ ok: true });
    });

    socket.on('message:send', (payload, acknowledge) => {
      const ack = typeof acknowledge === 'function' ? acknowledge : () => {};
      const roomId = socket.data.roomId;
      if (!roomId || !socket.rooms.has(`room:${roomId}`)) {
        return ack({ ok: false, error: 'Join a room before sending a message.' });
      }
      const text = typeof payload?.text === 'string' ? payload.text : '';
      if (!text.trim() || text.length > MAX_MESSAGE_LENGTH) {
        return ack({ ok: false, error: `Message must be 1–${MAX_MESSAGE_LENGTH} characters.` });
      }

      const message = {
        id: crypto.randomUUID(),
        roomId,
        participantId: socket.data.participantId,
        sender: socket.data.displayName,
        text,
        createdAt: new Date().toISOString(),
      };
      try {
        const saved = saveMessage.run(message.id, message.roomId, message.participantId, message.sender, message.text, message.createdAt);
        message.sequence = Number(saved.lastInsertRowid);
      } catch (error) {
        console.error('Could not store chat message:', error.message);
        return ack({ ok: false, error: 'Could not save the message. Please try again.' });
      }
      io.to(`room:${roomId}`).emit('message:new', message);
      ack({ ok: true, message });
    });
  });

  return {
    app,
    server,
    io,
    db,
    listen(port = process.env.PORT || 3000, host = '0.0.0.0') {
      return new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(port, host, () => {
          server.off('error', reject);
          resolve(server.address());
        });
      });
    },
    async close() {
      await new Promise((resolve) => io.close(resolve));
      db.close();
    },
  };
}

if (require.main === module) {
  const application = createApplication();
  const port = Number(process.env.PORT || 3000);
  application.listen(port).then((address) => {
    console.log(`Chat Rooms listening at http://localhost:${address.port}`);
  }).catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
}

module.exports = { createApplication };
