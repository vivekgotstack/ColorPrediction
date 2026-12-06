# Chroma

Chroma is a compact Next.js color-prediction table for a classroom casino simulation. Players use free play credits. Red, green, and violet each display their chance and total payout before a prediction is locked.

## Run locally

Requires Node.js 24 or newer.

```powershell
npm ci
npm run dev
```

Open [the table](http://127.0.0.1:3000). For the production build, run `npm run build` followed by `npm start`.

## Control room

Click the small slotted screw in the bottom-right corner of the Round history card. Set `ADMIN_PASSWORD` in `.env.local` and restart the server to enable sign-in. To generate a password for a new checkout, run `node -p "require('node:crypto').randomBytes(24).toString('base64url')"`. Add the generated value as `ADMIN_PASSWORD=...` in `.env.local`.

The control room offers difficulty presets, individual color odds and payouts, round length, stake limits, starting credits, a table name, and a pause switch. Changes to the round rules apply to the next round. A pause takes effect after the current round closes. Changing the admin password invalidates existing admin sessions.

## Round integrity

The server creates timed rounds and chooses the result with a 256-bit random seed. The SHA-256 commitment includes the seed, round ID, timestamps, and published rules. The server reveals the seed only after the round closes. The Verify button recomputes the commitment and weighted result in the browser.

SQLite records a single prediction per round and browser session. It updates the stake, prediction, result, and payout in transactions, so duplicate submissions and simultaneous requests cannot debit or pay the same prediction twice. Play balances belong to browser sessions. The database and local credentials are excluded from Git.

For hosted classroom use, run a Node server with writable persistent storage, set `GAME_DB_PATH` to a file on that volume, and set `APP_ORIGIN` to the public HTTPS origin. Place the server behind an HTTPS reverse proxy. The default local database is `.data/chroma.db`.
