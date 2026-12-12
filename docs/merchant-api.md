---
id: merchant-api
title: Merchant API & Status Webhooks
---

# GoDelivery Merchant API

This guide is for developers connecting a merchant's website or system to GoDelivery. You can:

1. **Create delivery orders** from your system.
2. **Receive order status updates** automatically through a webhook, to show tracking to your customers.
3. **Look up an order** at any time.

Base URL: `https://godelivery-lb.com/api`

All requests and responses are JSON (`Content-Type: application/json`).

---

## 1. Authentication

The merchant creates an API key in their GoDelivery dashboard: **Settings → Integrations → WordPress + API → Create key**. The key looks like `gd_live_…` and is shown **only once**.

Send it in every request:

```
Authorization: Bearer gd_live_xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx
```

- Keep the key on your server. Never put it in browser JavaScript or a mobile app.
- A key works only with the orders API (`/api/orders/...`).
- If a key leaks, revoke it in the dashboard and create a new one. Revoking takes effect immediately.

| Response | Meaning |
|---|---|
| `401 Invalid API key` | Key is wrong or was revoked |
| `403` | Key used outside the orders API, or the merchant account is blocked |

---

## 2. Order statuses

| `status` | `status_code` | Label | Meaning | Suggested text for your customer (`customer_status`) |
|---|---|---|---|---|
| `new` | 1 | New | Order received by GoDelivery, not picked up yet | `order_received`: "Order received" |
| `warehouse` | 0 | Warehouse | At the GoDelivery warehouse | `at_warehouse`: "At our warehouse" |
| `picked_up` | 2 | Picked Up | With the driver, out for delivery | `out_for_delivery`: "Out for delivery" |
| `delivered` | 3 | Delivered | Delivered to the customer | `delivered`: "Delivered" |
| `cancelled` | 4 | Cancelled | Cancelled or refused | `cancelled`: "Cancelled" |
| `collected` | 6 | Collected | Delivered; the driver has handed in the cash | `delivered` |
| `paid` | 5 | Paid | Delivered; GoDelivery has paid the merchant | `delivered` |

`collected` and `paid` are accounting steps between GoDelivery and the merchant. Your customer should simply see "Delivered", which is why `customer_status` is `delivered` for both.

**Tip:** show `customer_status` to your customers. Use `status` for your own logic.

Statuses usually go `new → (warehouse) → picked_up → delivered → collected → paid`. An admin can correct a mistake, so a status can also move **backwards**. Always show the latest status you received.

---

## 3. Create an order

`POST /api/orders`

```json
{
  "ref": "WEB-10023",
  "c": {
    "f": "Ahmad",
    "l": "Khalil",
    "p": "71123456",
    "loc": {
      "d": "Beirut",
      "cty": "Hamra",
      "a": "Bliss street, building 12, 3rd floor"
    }
  },
  "pr": {
    "t": 45.5
  },
  "eN": "Call before arriving"
}
```

| Field | Required | Description |
|---|---|---|
| `ref` | Recommended | **Your own order number** (max 100 characters). It is sent back in every webhook, and you can look an order up by it. Each `ref` can be used only once. |
| `c.f` | Yes | Customer first name |
| `c.l` | No | Customer last name |
| `c.p` | Yes* | Customer phone |
| `c.loc.d` | Yes* | District |
| `c.loc.cty` | Yes* | City / area |
| `c.loc.a` | Yes* | Full address (max 500 characters) |
| `pr.t` | Yes | Amount the driver collects from the customer, in USD. Use `0` if the order is already paid. |
| `pr.d` | No | Delivery charge. If you leave it out, the merchant's own price for the district/city is used. |
| `eN` | No | Note for the driver |

\* Send either the district **and** city, or a full address. The phone can be left out only if it is written inside the address.

**Response `201`:**

```json
{
  "message": "Order created successfully",
  "order": {
    "id": "abc1052",
    "ref": "WEB-10023",
    "s": 1,
    "c": { "f": "Ahmad", "l": "Khalil", "p": "71123456", "loc": { "d": "Beirut", "cty": "Hamra", "a": "Bliss street, building 12, 3rd floor" } },
    "pr": { "t": 45.5, "d": 4 }
  }
}
```

`order.id` is the **GoDelivery order ID**. It is printed on the shipping label and used for tracking. Save it next to your own order.

**Sending the same order twice is safe.** If a request times out, send it again with the same `ref`. If the order was already created, you get `409` with the existing ID instead of a second delivery:

```json
{ "error": "An order with this ref already exists", "order_id": "abc1052" }
```

---

## 4. Look up an order

| Request | Description |
|---|---|
| `GET /api/orders/{id}` | By GoDelivery order ID |
| `GET /api/orders/ref/{ref}` | By your own order number (`ref`) |

The response is the order object shown above. `s` is the numeric `status_code` from the table in section 2.

Use these to check a status on demand. For live updates, use the webhook (section 6) instead of polling.

---

## 5. Cancel an order

`DELETE /api/orders/{id}`

This works only while the order is still `new` (not picked up yet). After that, contact GoDelivery to cancel.

---

## 6. Status webhook

The merchant enters your URL in **Settings → Integrations → WordPress + API → Order status webhook**. Every time an order's status changes (including when it is created), GoDelivery sends a `POST` to that URL.

- The URL must be public and use `https://`.
- Reply with any **2xx** status within **10 seconds**. Do the slow work after replying.
- If your server is down or answers with an error, GoDelivery retries 7 more times over about 1.5 days (after 1 min, 5 min, 30 min, 2 h, 6 h, 12 h, 24 h). The merchant can see every delivery and retry failed ones in the dashboard.
- The **"Send test"** button sends a `ping` event to check your endpoint.

### Request

```
POST https://your-website.com/godelivery/webhook
Content-Type: application/json
User-Agent: GoDelivery-Webhooks/1.0
X-GoDelivery-Event: order.status_changed
X-GoDelivery-Delivery: 61df3523-38e8-46b9-91ae-c2bfe74775e2
X-GoDelivery-Timestamp: 1765531401
X-GoDelivery-Signature: sha256=5d1c8f...
```

```json
{
  "id": "61df3523-38e8-46b9-91ae-c2bfe74775e2",
  "event": "order.status_changed",
  "created_at": "2026-12-12T08:33:21.195Z",
  "data": {
    "order_id": "abc1052",
    "reference": "WEB-10023",
    "status": "picked_up",
    "status_code": 2,
    "status_label": "Picked Up",
    "customer_status": "out_for_delivery",
    "status_updated_at": "2026-12-12T08:33:21.177Z",
    "tracking_url": "https://godelivery-lb.com/track?id=abc1052"
  }
}
```

| Field | Description |
|---|---|
| `id` | Unique delivery ID. A delivery can occasionally arrive twice (e.g. on retry), so ignore an `id` you have already processed. |
| `event` | `order.status_changed`, or `ping` for test deliveries |
| `data.order_id` | GoDelivery order ID |
| `data.reference` | Your `ref` from when you created the order (`null` if none) |
| `data.status`, `status_code`, `status_label` | The new status (see section 2) |
| `data.customer_status` | What to show your customer |
| `data.status_updated_at` | When the status changed. If an update arrives with an **older** time than one you already have, ignore it. |
| `data.tracking_url` | GoDelivery tracking page you can link your customer to |

### Verify the signature

Every request is signed with the merchant's **signing secret** (`whsec_…`, shown in the dashboard). Always verify it, so nobody else can send fake updates to your URL.

1. Take the **raw request body** exactly as received (before JSON parsing).
2. Compute `HMAC-SHA256(secret, timestamp + "." + rawBody)` as hex, where `timestamp` is the `X-GoDelivery-Timestamp` header.
3. Compare it with the `X-GoDelivery-Signature` header (after `sha256=`) using a constant-time comparison.
4. Reject the request if the timestamp is more than 5 minutes old.

**Node.js (Express)**

```js
import crypto from "node:crypto";
import express from "express";

const app = express();
const SECRET = process.env.GODELIVERY_WEBHOOK_SECRET;

app.post("/godelivery/webhook", express.raw({ type: "application/json" }), (req, res) => {
  const timestamp = req.get("X-GoDelivery-Timestamp");
  const received = (req.get("X-GoDelivery-Signature") || "").replace("sha256=", "");
  const expected = crypto.createHmac("sha256", SECRET).update(`${timestamp}.${req.body}`).digest("hex");

  const valid =
    received.length === expected.length &&
    crypto.timingSafeEqual(Buffer.from(received), Buffer.from(expected)) &&
    Math.abs(Date.now() / 1000 - Number(timestamp)) < 300;
  if (!valid) return res.status(401).send("invalid signature");

  const event = JSON.parse(req.body);
  res.sendStatus(200); // reply first, then process

  if (event.event === "order.status_changed") {
    // update your order where your order number = event.data.reference
  }
});
```

**PHP**

```php
<?php
$secret    = getenv('GODELIVERY_WEBHOOK_SECRET');
$rawBody   = file_get_contents('php://input');
$timestamp = $_SERVER['HTTP_X_GODELIVERY_TIMESTAMP'] ?? '';
$received  = str_replace('sha256=', '', $_SERVER['HTTP_X_GODELIVERY_SIGNATURE'] ?? '');
$expected  = hash_hmac('sha256', $timestamp . '.' . $rawBody, $secret);

if (!hash_equals($expected, $received) || abs(time() - (int)$timestamp) > 300) {
    http_response_code(401);
    exit('invalid signature');
}

$event = json_decode($rawBody, true);
http_response_code(200);

if ($event['event'] === 'order.status_changed') {
    $myOrderNumber = $event['data']['reference'];
    $status        = $event['data']['customer_status'];
    // update your order here
}
```

---

## 7. Errors

| Status | Meaning |
|---|---|
| `400` | Invalid or missing fields. The `error` (or `errors`) field says which. |
| `401` | Missing, wrong or revoked API key |
| `403` | Not allowed for this key |
| `404` | Order not found, or not one of this merchant's orders |
| `409` | Duplicate `ref` (the existing `order_id` is returned) |
| `429` | Too many requests. Wait and retry. |

---

## 8. Shipping labels

GoDelivery prints a 60×40 mm label with a barcode of the **GoDelivery order ID** (`order.id`). Drivers and the warehouse scan that barcode. If you print labels from your own system, the label must include the GoDelivery order ID as a Code 128 barcode. Contact GoDelivery to agree on a custom label design.
