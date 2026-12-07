# Thulla online

Sign in with Google, create a lobby, share the 5-letter code, play Thulla with friends (3 to 8 players; computer players can fill empty seats).

## 1. Get a Google Client ID (once, free)

1. Open https://console.cloud.google.com/ and create a project called `Thulla`.
2. Go to **Google Auth Platform** and fill in the consent screen (app name, your email, audience **External**).
3. Under **Audience**, press **Publish app** so any friend can sign in, not only test users.
4. Under **Clients**, create a client of type **Web application**.
5. In **Authorised JavaScript origins** add `http://localhost` and `http://localhost:3000`. After putting the game online, add that `https://...` address too.
6. Copy the Client ID (it ends in `.apps.googleusercontent.com`) into `config.json`:

```json
{ "googleClientId": "PASTE_IT_HERE" }
```

The Client ID is public by design. You do not need the client secret.

## 2. Run it

```
node server.js
```

Open http://localhost:3000. Opening `index.html` by double-click no longer works, because the server runs the game.

## 3. Let friends join

`localhost` is only your own computer, and Google sign-in will not work from a plain `http://192.168...` address. To play from other devices, put the folder on a Node host with HTTPS (Render, Railway and similar):

- Start command: `node server.js`
- Environment variables: `GOOGLE_CLIENT_ID`, and `SESSION_SECRET` (any long random text)
- Run a single instance: lobbies are kept in memory.

## Good to know

- Accounts (name, picture, games played, times lost) are saved in `data/accounts.json`. On hosts with a temporary disk (free plans) this resets after a restart or redeploy.
- A restart also closes open lobbies.
- If someone disconnects for 30 seconds, a computer plays for them until they return.
- **Your own thulla sound:** put a recording named `thulla.mp3` in this folder. Without it, the browser's voice says "Thulla!".

## Tests

```
node test.js
node test-server.js
```
