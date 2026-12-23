# Conversions page (Meta Pixel + Conversions API)

A single page at `/conversions` that fires events two ways:

1. **Meta Pixel** in the browser (`fbq`).
2. **Conversions API** from the server (`POST /api/conversions` → `graph.facebook.com/{PIXEL_ID}/events`).

Both calls share one `event_id`, so Meta deduplicates them and counts each conversion once.

## Setup

1. In Meta Events Manager, get your **Pixel ID** and create a **Conversions API access token** (Data sources → your pixel → Settings → Conversions API).
2. Configure environment variables:

   ```bash
   cp .env.example .env
   # edit .env with PIXEL_ID and ACCESS_TOKEN
   ```

3. Start the server (Node 18+, no dependencies):

   ```bash
   export PIXEL_ID=your_pixel_id
   export ACCESS_TOKEN=your_token
   export TEST_EVENT_CODE=TEST12345   # optional, for testing
   npm start
   ```

4. Open http://localhost:3000/conversions and click the buttons.
5. Check Events Manager → Test events to see the server and browser events arrive with matching `event_id`s.

## Events

`PageView` (automatic), `Lead`, `AddToCart`, `Purchase` (sends `value` and `currency`), plus `ViewContent`, `InitiateCheckout`, `CompleteRegistration` are allowed by the server.

## Notes

- Personal data (email, phone, names) is SHA-256 hashed on the server before it is sent, as Meta requires.
- The server adds the client IP and user agent from the request; `fbp` and `fbc` cookies are forwarded from the browser to improve matching.
- Remove `TEST_EVENT_CODE` before going live, or events will show only in the test tab.
- The access token must stay on the server. Do not put it in the HTML.
