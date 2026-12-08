# Chat Rooms

Create a public room, copy its invite link, and chat in real time. One Node.js 24 process serves the lobby, chat pages, HTTP API, and Socket.IO connection.

## Run locally

From the project directory, use Node.js 24 and run these commands.

```sh
npm install
npm start
```

Open [http://localhost:3000](http://localhost:3000). SQLite creates `data/chatrooms.sqlite` on first launch. Leave that file in place when restarting to preserve room links and conversations. Set `PORT` to change the listening port or `CHATROOMS_DB_PATH` to choose a different database file.

## Try it with two people

1. Open the lobby in a regular window and a private window. Enter **Alice** in the first and **Bob** in the second.
2. As Alice, choose **Add Chatroom**, enter **Interview Prep**, and select **Create & Join**. In Bob's open lobby, the new room appears automatically. Select **Start Chat**.
3. Send “Ready to practice?” from Alice and reply from Bob. Enter sends and Shift+Enter inserts a new line.
4. Choose **Copy invite link** and paste the link into a fresh browser session. Enter a name to see the conversation. For a friend on another device on the same network, open the lobby using the host computer's reachable network address before copying the link. A localhost link opens on the device that clicks it.
5. Stop the server with Ctrl+C while both windows are open, then run `npm start` again. The windows should show **Reconnecting…**, disable sending, and recover the same room and history.

## Delivery and storage

`GET /api/rooms` lists rooms. `POST /api/rooms` validates the name, assigns a UUID, saves the room, and announces it to connected clients. The invite URL uses that UUID, so it stays valid after a restart.

A Socket.IO connection joins one room at a time. Joining returns the latest 100 saved messages, oldest first. The server validates each send, assigns a message ID and timestamp, and writes it to SQLite before broadcasting to that room. The browser uses message IDs to merge history and live updates, renders text literally, and shows times in the reader's time zone. A tab keeps its display name and participant ID across refreshes so two users can share a name.

## Run the checks

```sh
npm test
```

The tests start isolated servers and use temporary databases. Real Socket.IO clients exercise delivery, room isolation, validation, and the history limit. The browser test uses separate Chrome or Chromium sessions to exercise the app. Set `CHROME_BIN` to the browser executable if it is installed outside the paths detected by the test. The browser check is skipped when no supported browser is found.

## Deploy to Render

The `render.yaml` Blueprint configures a Node.js web service with a persistent disk for the SQLite database. In Render, create a new Blueprint Instance from this repository and select the `main` branch. The service uses Render's paid Starter plan because persistent disks aren't available on free web services. Keep the disk mounted at `/var/data`; the database path is configured as `/var/data/chatrooms.sqlite`.
