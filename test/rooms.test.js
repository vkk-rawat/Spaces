const { test, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { io: createClient } = require('socket.io-client');
const { createApplication } = require('../server');

const participants = new Map();
let tempDir;
let application;
let baseUrl;

async function startServer() {
  application = createApplication({ databasePath: path.join(tempDir, 'rooms.sqlite') });
  const address = await application.listen(0, '127.0.0.1');
  baseUrl = `http://127.0.0.1:${address.port}`;
}

async function stopServer() {
  for (const socket of participants.keys()) socket.close();
  participants.clear();
  await application.close();
}

beforeEach(async () => {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'chat-rooms-'));
  await startServer();
});

afterEach(async () => {
  await stopServer();
  fs.rmSync(tempDir, { recursive: true, force: true });
});

async function connectClient() {
  const socket = createClient(baseUrl, { reconnection: false, timeout: 3000 });
  participants.set(socket, crypto.randomUUID());
  await new Promise((resolve, reject) => {
    socket.once('connect', resolve);
    socket.once('connect_error', reject);
  });
  return socket;
}

function request(socket, event, ...args) {
  return socket.timeout(3000).emitWithAck(event, ...args);
}

function join(socket, room, displayName = 'Alex') {
  return request(socket, 'room:join', { roomId: room.id, participantId: participants.get(socket), displayName });
}

function send(socket, text) {
  return request(socket, 'message:send', { text });
}

function postRoom(name) {
  return fetch(`${baseUrl}/api/rooms`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name }),
  });
}

async function createRoom(name) {
  const response = await postRoom(name);
  assert.equal(response.status, 201);
  return response.json();
}

function record(socket, event) {
  const received = [];
  socket.on(event, (data) => received.push(data));
  return received;
}

test('HTTP room creation validates names and updates both open lobbies once', async () => {
  const [alice, bob] = await Promise.all([connectClient(), connectClient()]);
  const aliceRooms = record(alice, 'rooms:created');
  const bobRooms = record(bob, 'rooms:created');
  assert.deepEqual(await (await fetch(`${baseUrl}/api/rooms`)).json(), []);
  for (const name of ['  ', 'a'.repeat(61), 7]) {
    assert.equal((await postRoom(name)).status, 400);
  }
  const room = await createRoom(' Interview Prep ');
  assert.equal(room.name, 'Interview Prep');
  assert.ok(room.id);
  assert.deepEqual(await (await fetch(`${baseUrl}/api/rooms`)).json(), [room]);
  assert.equal((await fetch(`${baseUrl}/api/rooms/missing`)).status, 404);
  // Each acknowledgment follows all previously queued packets for that client.
  await Promise.all([join(alice, room), join(bob, room)]);
  assert.deepEqual(aliceRooms, [room]);
  assert.deepEqual(bobRooms, [room]);
});

test('both participants receive each saved message once and in the same order', async () => {
  const room = await createRoom('Interview Prep');
  const [alice, bob] = await Promise.all([connectClient(), connectClient()]);
  const aliceMessages = record(alice, 'message:new');
  const bobMessages = record(bob, 'message:new');
  assert.equal((await join(alice, room)).ok, true);
  assert.equal((await join(bob, room)).ok, true);
  const first = await send(alice, 'Ready to practice?');
  const second = await send(bob, '<b>hello</b>\nReady! ');
  assert.ok(first.ok && second.ok);
  assert.equal(first.message.sender, second.message.sender);
  assert.notEqual(first.message.participantId, second.message.participantId);
  assert.notEqual(first.message.id, second.message.id);
  assert.ok(first.message.sequence < second.message.sequence);
  assert.equal(new Date(first.message.createdAt).toISOString(), first.message.createdAt);
  assert.equal(second.message.text, '<b>hello</b>\nReady! ');
  const expected = [first.message, second.message];
  const histories = await Promise.all([join(alice, room), join(bob, room)]);
  for (const result of histories) assert.deepEqual(result.messages, expected);
  assert.deepEqual(aliceMessages, expected);
  assert.deepEqual(bobMessages, expected);
});

test('switching and leaving rooms changes who can send and receive', async () => {
  const prep = await createRoom('Interview Prep');
  const weekend = await createRoom('Weekend Plans');
  const [alice, bob] = await Promise.all([connectClient(), connectClient()]);
  const aliceMessages = record(alice, 'message:new');
  const bobMessages = record(bob, 'message:new');
  await Promise.all([join(alice, prep), join(bob, prep)]);
  assert.equal((await join(bob, weekend)).ok, true);
  const inPrep = await send(alice, 'In Interview Prep');
  const inWeekend = await send(bob, 'In Weekend Plans');
  assert.deepEqual(await request(bob, 'room:leave'), { ok: true });
  assert.equal((await send(bob, 'After leaving')).ok, false);
  await join(alice, weekend);
  const afterLeave = await send(alice, 'Still in Weekend Plans');
  assert.deepEqual((await join(bob, prep)).messages, [inPrep.message]);
  assert.deepEqual((await join(alice, weekend)).messages, [inWeekend.message, afterLeave.message]);
  assert.deepEqual(aliceMessages, [inPrep.message, afterLeave.message]);
  assert.deepEqual(bobMessages, [inWeekend.message]);
});

test('invalid joins, invalid messages, and failed saves never publish a message', async () => {
  const room = await createRoom('Interview Prep');
  const socket = await connectClient();
  const events = record(socket, 'message:new');
  assert.equal((await send(socket, 'Before joining')).ok, false);
  assert.equal((await join(socket, { id: 'missing' })).error, 'Room not found');
  for (const displayName of ['   ', 'a'.repeat(33), 5]) {
    assert.equal((await join(socket, room, displayName)).ok, false);
  }
  const invalidId = await request(socket, 'room:join', { roomId: room.id, displayName: 'Alex', participantId: 'Alex' });
  assert.equal(invalidId.ok, false);
  await join(socket, room);
  for (const text of [' \n ', 'a'.repeat(2001), 5]) {
    assert.equal((await send(socket, text)).ok, false);
  }
  // Exercise a real SQLite write failure and recovery on this isolated database.
  application.db.exec('PRAGMA query_only = ON');
  assert.equal((await send(socket, 'Storage is read only')).ok, false);
  application.db.exec('PRAGMA query_only = OFF');
  assert.deepEqual((await join(socket, room)).messages, []);
  const saved = await send(socket, 'Storage is writable again');
  assert.equal(saved.ok, true);
  assert.deepEqual((await join(socket, room)).messages, [saved.message]);
  assert.deepEqual(events, [saved.message]);
});

test('joining returns exactly the latest 100 messages in send order', async () => {
  const room = await createRoom('History');
  const alice = await connectClient();
  await join(alice, room);
  const sent = [];
  for (let i = 0; i < 103; i++) {
    const result = await send(alice, `Message ${i}`);
    assert.equal(result.ok, true);
    sent.push(result.message);
  }
  const newcomer = await connectClient();
  assert.deepEqual((await join(newcomer, room)).messages, sent.slice(-100));
});

test('reopening the SQLite file preserves the invite ID and message history', async () => {
  const room = await createRoom('Interview Prep');
  const alice = await connectClient();
  await join(alice, room);
  const { message } = await send(alice, 'Before restart');
  await stopServer();
  await startServer();
  const persistedRoom = await (await fetch(`${baseUrl}/api/rooms/${room.id}`)).json();
  assert.deepEqual(persistedRoom, room);
  const visitor = await connectClient();
  assert.deepEqual((await join(visitor, room)).messages, [message]);
});
