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

Click or tap the small slotted screw in the bottom-right corner of the Round history card 15 times to open the control room. Set `ADMIN_PASSWORD` in `.env.local` and restart the server to enable sign-in. To generate a password for a new checkout, run `node -p "require('node:crypto').randomBytes(24).toString('base64url')"`. Add the generated value as `ADMIN_PASSWORD=...` in `.env.local`.

The control room offers difficulty presets, individual color odds and payouts, round length, stake limits, starting credits, a table name, and a pause switch. Changes to the round rules apply to the next round. A pause takes effect after the current round closes. Changing the admin password invalidates existing admin sessions.

## Player accounts

Open **Account** in the top bar to create a username and password, sign in, or view your play-credit balance. Registering preserves your guest balance and history. Signing in on another device loads the same account. The control room’s **Users** tab lists registered players and their balances and prediction counts.

## Round integrity

The server creates timed rounds and chooses the result with a 256-bit random seed. The SHA-256 commitment includes the seed, round ID, timestamps, and published rules. The server reveals the seed only after the round closes. The Verify button recomputes the commitment and weighted result in the browser.

SQLite records a single prediction per round and browser session. It updates the stake, prediction, result, and payout in transactions, so duplicate submissions and simultaneous requests cannot debit or pay the same prediction twice. Play balances belong to browser sessions. The database and local credentials are excluded from Git.

For hosted classroom use, run a Node server with writable persistent storage, set `GAME_DB_PATH` to a file on that volume, and set `APP_ORIGIN` to the public HTTPS origin. Place the server behind an HTTPS reverse proxy. The default local database is `.data/chroma.db`.

## Notifications

The bell opens the inbox. Players can opt into newsletters and mobile round-result alerts. The wallet accepts one pending demo withdrawal per player. Submitting a request reserves play credits. An admin can approve the simulation or decline it and return the credits. There are no payment accounts or transfers.

In the control room, open **Alerts & withdrawals** to review requests, publish or schedule newsletters, and schedule or cancel maintenance. Maintenance blocks new predictions while existing predictions settle. The app can announce a break up to five minutes before it starts, when it starts, and when it ends. The server checks schedules and closes rounds in the background while it is running.

In-app alerts work without extra credentials. For mobile Web Push, host the app over HTTPS, generate a VAPID keypair with `npx web-push generate-vapid-keys`, and set `PUSH_PUBLIC_KEY`, `PUSH_PRIVATE_KEY`, and `PUSH_SUBJECT` in `.env.local`. Players can enable mobile alerts from the inbox. Admins can enable them from the control room. On iPhone or iPad, install Chroma through **Add to Home Screen** before enabling notifications. Supported Android browsers can enable them from the site.

With Web Push configured, set `RABBITMQ_URL` to use a durable RabbitMQ quorum queue and publisher confirms. Give each Chroma database its own `ALERT_QUEUE` or RabbitMQ virtual host. If the broker goes down, the app retains pending delivery jobs in SQLite and retries. Without a broker URL, the server sends Web Push directly. Keep a long-running Node process active for timely delivery and schedule alarms.
