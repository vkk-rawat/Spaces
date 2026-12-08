const { test } = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { chromium } = require('playwright-core');

const chromePath = [
  process.env.CHROME_BIN,
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
  '/usr/bin/google-chrome',
  '/usr/bin/chromium',
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
].find((candidate) => candidate && fs.existsSync(candidate));

async function startServer(databasePath, port = 0) {
  const server = spawn(process.execPath, [require.resolve('../server')], {
    env: { ...process.env, CHATROOMS_DB_PATH: databasePath, PORT: String(port) },
    stdio: ['ignore', 'pipe', 'inherit'],
    windowsHide: true,
  });
  // PORT=0 makes the OS assign an available port for the first launch.
  try {
    const [output] = await Promise.race([
      once(server.stdout, 'data', { signal: AbortSignal.timeout(8000) }),
      once(server, 'exit').then(([code]) => { throw new Error('Server exited during startup: ' + code); }),
    ]);
    const match = /Chat Rooms listening at http:\/\/localhost:(\d+)/.exec(output.toString());
    assert.ok(match, 'Server reports its listening port');
    return { process: server, port: Number(match[1]) };
  } catch (error) {
    await stopServer(server);
    throw error;
  }
}

async function stopServer(server) {
  if (!server?.pid || server.exitCode !== null || server.signalCode !== null) return;
  const exited = once(server, 'exit');
  server.kill();
  await exited;
}

function connected(page) {
  return page.locator('#connection-copy').filter({ hasText: /^Connected$/ }).waitFor();
}

async function createRoom(page, name) {
  await page.locator('#add-room').click();
  await page.getByLabel('Room name', { exact: true }).fill(name);
  await page.getByRole('button', { name: 'Create & Join' }).click();
  await page.getByRole('heading', { name, exact: true }).waitFor();
  await connected(page);
}

async function send(page, message) {
  await page.getByRole('textbox', { name: 'Message', exact: true }).fill(message);
  await page.getByRole('button', { name: 'Send', exact: true }).click();
  await page.getByText(message, { exact: true }).waitFor();
}

async function assertHistory(page, expected) {
  await page.waitForFunction((count) => document.querySelectorAll('.message-text').length >= count, expected.length);
  assert.deepEqual(await page.locator('.message-text').allTextContents(), expected);
}

test('Chrome sessions exchange messages, follow invites and recover after a process restart', {
  skip: !chromePath && 'No Chrome/Chromium installation found',
  timeout: 60000,
}, async () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'chat-rooms-ui-'));
  const databasePath = path.join(tempDir, 'rooms.sqlite');
  let server;
  let browser;
  try {
    server = await startServer(databasePath);
    const baseUrl = 'http://127.0.0.1:' + server.port;
    browser = await chromium.launch({ executablePath: chromePath, headless: true });
    const aliceContext = await browser.newContext();
    const bobContext = await browser.newContext();
    const alice = await aliceContext.newPage();
    const bob = await bobContext.newPage();
    await Promise.all([alice, bob].map((page) => page.goto(baseUrl, { waitUntil: 'domcontentloaded' })));
    await bob.getByText('No rooms yet. Create the first one.', { exact: true }).waitFor();
    await connected(bob);

    await alice.getByLabel('Your display name').fill('Alice');
    await createRoom(alice, 'Interview Prep');
    await bob.getByText('Interview Prep', { exact: true }).waitFor();
    await bob.getByLabel('Your display name').fill('Bob');
    await bob.getByRole('button', { name: 'Start Chat' }).click();
    await connected(bob);

    const prompt = 'Ready to practice?';
    const reply = 'Ready.\nYour turn!';
    const aliceInput = alice.getByRole('textbox', { name: 'Message', exact: true });
    const bobInput = bob.getByRole('textbox', { name: 'Message', exact: true });
    await aliceInput.fill('    ');
    await aliceInput.press('Enter');
    await aliceInput.fill(prompt);
    await aliceInput.press('Enter');
    await assertHistory(bob, [prompt]);
    await bobInput.fill('Ready.');
    await bobInput.press('End');
    await bobInput.press('Shift+Enter');
    await bobInput.pressSequentially('Your turn!');
    assert.equal(await bobInput.inputValue(), reply);
    await bobInput.press('Enter');
    await assertHistory(alice, [prompt, reply]);
    await assertHistory(bob, [prompt, reply]);
    assert.deepEqual(await alice.locator('.message-mine .message-text').allTextContents(), [prompt]);
    assert.deepEqual(await bob.locator('.message-mine .message-text').allTextContents(), [reply]);
    assert.deepEqual(await alice.locator('.message-sender').allTextContents(), ['Alice', 'Bob']);
    assert.ok(await alice.locator('.message time').first().textContent());

    await bob.getByRole('button', { name: 'Back to lobby' }).click();
    assert.equal(await bob.getByLabel('Your display name').inputValue(), 'Bob');
    await createRoom(bob, 'Weekend Plans');
    const weekend = 'Lunch on Saturday?';
    const markup = '<b>hello</b>';
    await send(bob, weekend);
    await send(alice, markup);
    await assertHistory(alice, [prompt, reply, markup]);
    await assertHistory(bob, [weekend]);
    assert.equal(await alice.locator('.message-text b').count(), 0);

    await aliceContext.grantPermissions(['clipboard-read', 'clipboard-write'], { origin: baseUrl });
    await alice.bringToFront();
    await alice.getByRole('button', { name: 'Copy invite link' }).click();
    await alice.getByRole('button', { name: 'Link copied' }).waitFor();
    const invite = await alice.evaluate(() => navigator.clipboard.readText());
    assert.equal(invite, alice.url());
    // A new tab with an opener inherits Alice's sessionStorage. It may use her
    // display name, but must not claim the messages written by her original tab.
    const popup = alice.waitForEvent('popup');
    await alice.evaluate(url => { window.open(url, '_blank'); }, invite);
    const secondTab = await popup;
    await connected(secondTab);
    await assertHistory(secondTab, [prompt, reply, markup]);
    assert.equal(await secondTab.locator('.message-mine').count(), 0);
    await secondTab.close();
    const guestContext = await browser.newContext({ viewport: { width: 390, height: 844 } });
    const guest = await guestContext.newPage();
    await guest.goto(invite, { waitUntil: 'domcontentloaded' });
    await guest.getByLabel('Your display name').fill('Alice');
    await guest.getByRole('button', { name: 'Join room' }).click();
    await connected(guest);
    await assertHistory(guest, [prompt, reply, markup]);
    assert.equal(await guest.locator('.message-mine').count(), 0, 'The other Alice has a separate participant ID');
    const guestMessage = 'I brought a practice question.';
    await send(guest, guestMessage);
    const beforeRestart = [prompt, reply, markup, guestMessage];
    await assertHistory(alice, beforeRestart);
    assert.deepEqual(await alice.locator('.message-mine .message-text').allTextContents(), [prompt, markup]);
    assert.deepEqual(await guest.locator('.message-mine .message-text').allTextContents(), [guestMessage]);
    const bounds = await guest.locator('#message-input').boundingBox();
    assert.ok(bounds && bounds.y >= 0 && bounds.y + bounds.height <= 844, 'Composer stays in the mobile viewport');

    await stopServer(server.process);
    const draft = 'Back after the restart.';
    for (const page of [alice, bob, guest]) {
      await page.getByText('Reconnecting…', { exact: true }).waitFor();
      await page.locator('#message-input').fill(draft);
      assert.equal(await page.getByRole('button', { name: 'Send', exact: true }).isDisabled(), true);
    }
    await guestContext.setOffline(true);
    server = await startServer(databasePath, server.port);
    await Promise.all([connected(alice), connected(bob)]);
    await assertHistory(alice, beforeRestart);
    await assertHistory(bob, [weekend]);
    await send(alice, draft);
    await guestContext.setOffline(false);
    await connected(guest);
    const afterRestart = [...beforeRestart, draft];
    await assertHistory(guest, afterRestart);
    await assertHistory(alice, afterRestart);
    assert.equal(guest.url(), invite);
    await guest.reload({ waitUntil: 'domcontentloaded' });
    await connected(guest);
    await assertHistory(guest, afterRestart);
    assert.deepEqual(await guest.locator('.message-mine .message-text').allTextContents(), [guestMessage]);
    await guest.setViewportSize({ width: 390, height: 465 });
    const log = guest.getByRole('log');
    assert.ok(await log.evaluate((element) => element.scrollHeight > element.clientHeight), 'Short viewport scrolls message history');
    await log.evaluate((element) => { element.scrollTop = element.scrollHeight; });
    const shortBounds = await guest.locator('#message-input').boundingBox();
    assert.ok(shortBounds && shortBounds.y + shortBounds.height <= 465, 'Composer remains reachable below a scrolling history');

    await guest.goto(baseUrl + '/room/not-a-real-room', { waitUntil: 'domcontentloaded' });
    await guest.getByRole('heading', { name: 'Room not found' }).waitFor();
    await guest.getByRole('link', { name: 'Back to lobby' }).click();
    await guest.getByText('Interview Prep', { exact: true }).waitFor();
  } finally {
    await browser?.close();
    await stopServer(server?.process);
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});
