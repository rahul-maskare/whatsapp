# Channel Questions (HTML + CSS + JS only)

No build step, no server, no database. Three files: `index.html`, `style.css`, `app.js`.

## Two posting modes
- **Official WhatsApp app (default):** no API, no token, nothing third-party. At your post time the app shows a "Ready to post" card (and a desktop notification if enabled) with *Copy question*, *Copy options* (polls) and *Open channel*. You post it yourself in WhatsApp, then press *I posted it*.
- **Automatic via API:** needs a third-party gateway (Whapi.Cloud / WAHA). See limits below.

WhatsApp does not offer an official API for posting to Channels, which is why fully automatic posting always needs a third-party service.

## Run it
Serve the folder (opening `index.html` directly also works in most browsers, but a local server is more reliable):

    python3 -m http.server 8080      # then open http://localhost:8080

1. **Schedule** tab: enter API URL (Whapi.Cloud: `https://gate.whapi.cloud`), API token and Channel ID, set post time + timezone, press *Save settings* then *Test connection*.
   Don't know the Channel ID? Use **Find channel ID** on the Dashboard and press *Use this*.
2. **Questions** tab: add text/poll questions or bulk-import CSV/JSON.
3. Use **Send next question now** to test, then leave the tab open.

## Limits you should know
- **The scheduler only runs while the page is open** (it checks every 30 s and posts once per day after your post time). A closed tab or sleeping computer means no post. For true background posting you need a server.
- **CORS:** the browser calls the WhatsApp API directly. If your provider blocks browser requests you'll see a "blocked or failed" error; use a provider/proxy that allows CORS.
- **Token security:** the API token is stored in this browser's localStorage and sent from the page. Use it only on your own device and never host this page publicly with a token filled in.
- Data is per browser. Use **Export JSON** to back up your queue.
- Poll rules enforced: 2 to 12 options, title up to 255 chars, options up to 100 chars.

Requests sent (Whapi style): `POST /messages/text {to, body}`, `POST /messages/poll {to, title, options, count}` (count 0 = multiple answers), `GET /newsletters`.
