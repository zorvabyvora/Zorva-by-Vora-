# ZORVA by VORA - deploy (DEMO payment mode)
Files: index.html, worker.js, wrangler.toml, schema_all.sql, README.md

1. Put this folder on GitHub.
2. `npx wrangler login`
3. `npx wrangler d1 create zorva-db`
   Copy the database_id it prints into wrangler.toml (replace PASTE_D1_ID_HERE).
4. NEW database: run the schema ONE time only:
   `npx wrangler d1 execute zorva-db --remote --file=schema_all.sql`
   Running the whole file a second time gives "duplicate column" errors.
   ALREADY ran an older schema_all.sql? Do NOT run the file again. Run only the 5 live-video columns (one command each):
   `npx wrangler d1 execute zorva-db --remote --command "ALTER TABLE lives ADD COLUMN live_uid TEXT"`
   `npx wrangler d1 execute zorva-db --remote --command "ALTER TABLE lives ADD COLUMN whip_url TEXT"`
   `npx wrangler d1 execute zorva-db --remote --command "ALTER TABLE lives ADD COLUMN playback_url TEXT"`
   `npx wrangler d1 execute zorva-db --remote --command "ALTER TABLE lives ADD COLUMN rtmps_url TEXT"`
   `npx wrangler d1 execute zorva-db --remote --command "ALTER TABLE lives ADD COLUMN stream_key TEXT"`
5. `npx wrangler deploy`  (creates the Worker and the live/chat Durable Object)
6. Secrets, one at a time (it asks you to paste the value):
   `npx wrangler secret put ADMIN_CODE`
   `npx wrangler secret put SESSION_SECRET`  (run `openssl rand -hex 32` and paste the result)
   `npx wrangler secret put OWNER_EMAIL`
   LIVE VIDEO (Cloudflare Stream is a paid add-on - turn it on in the Cloudflare dashboard first):
   `npx wrangler secret put STREAM_ACCOUNT_ID`  (your Cloudflare Account ID)
   `npx wrangler secret put STREAM_API_TOKEN`   (API token with permission Stream: Edit)
   Without these two, Go LIVE still works as chat + gifts only (no video).
   Optional, for email: SITE_URL, RESEND_KEY, MAIL_FROM.
   Do NOT set ALCHEMY_KEY or ALCHEMY_SECRET yet. Leaving them out = demo payment mode.
7. Auto-deploy: Cloudflare dashboard > Workers & Pages > Create > Import repository. Deploy command: `npx wrangler deploy`.
8. Owner dashboard: yoursite/#admin (enter ADMIN_CODE). Approve creators and companies there.

Live video: the host's camera goes to Cloudflare Stream (WHIP); fans watch through the Stream player (HLS). Video can reach very large audiences; the chat room is one Durable Object and is practical for thousands of people, not millions.
Demo mode lets anyone create free gifts. Keep the link private until Alchemy Pay is wired.
