# Grocery List

A small phone app for planning grocery orders at Walmart, Sam's Club and Aldi (via Instacart).

- **Shopping Day:** recommends what's running out, based on how fast you use each item at any store, and how much you need. Each recommendation shows the product you last bought at each store with how many packs to get; tap one to put it on the shopping list. Tap **Ready** to get text you can hand to Claude to load the store carts. You check out yourself.
- **I shop about every __ days** (on Shopping Day, default 9): Recommended shows what runs out before your next trip, and Coming up covers the trip after (at least 20 days, for a missed trip).
- **Regular, occasional or one-off:** only items you buy on a steady rhythm (3+ restocks with steady gaps, or 6+ restocks) are Recommended. Items bought twice, or on and off, go under a collapsed **Might need**. Items bought once are never suggested, and turn regular by themselves once you keep buying them. Pace comes from the last six months.
  - An item you haven't bought for more than twice its usual gap (and at least 3 weeks past it) drops out until you buy it again. Staples (restocked 6+ times in the last year) move to Might need instead.
  - Multi-packs ("6 pk", "(2 pack)") count as that many of the item's usual pack.
  - Each **Not this time** stretches that item's expected gap by 15% until you next buy it.
  - Each item has a **Suggest it** setting: Automatically, Always (when it's due) or Never.
- **Restock rhythm:** an item is due once your next trip falls past the shortest typical gap between your purchases of it (the 15th percentile of its recent gaps), or when the stock maths says it runs out. Each trip where it was due and you didn't buy it pushes it back; after 3 such trips it moves to Might need.
- **How well is it doing? (History):** replays the last 6 months of trips, showing what Shopping Day would have shown the morning of each trip, compared with what you bought. It reports how many regular items Recommended caught, how many with Might need, and how many extras were listed. Logged trips are scored automatically. The dials are in `TUNE` at the top of `app.js`.
- **My Items:** each item (Eggs) holds its products at each store (Sam's 15-dozen case, Walmart 30-egg flat) with pack size, price and barcode. The app suggests items that look like the same thing at different stores so you can combine them.
- **Scan:** scan a barcode to check off a delivery or log a purchase. The barcode tells the app which product and how much you bought.
- **History:** spend by month and by store, plus a backup/restore option.

## Your data stays on the phone

The app stores everything in the phone's browser storage. Nothing about your purchases is in this repository.
The first time you open it, tap **Load items file** and pick the items file from your order history import.
Use **History > Save backup** to move your data to another phone.
Use **History > Load order history** to add a store's order history file. It adds the purchases the phone doesn't have yet and keeps everything else.

## How it's built

Plain HTML, CSS and JavaScript with no build step. It's hosted on GitHub Pages and can be installed to the home screen ("Add to Home screen" in Chrome).
Barcode scanning uses the browser's built-in barcode reader (Chrome on Android). Unknown barcodes are looked up on Open Food Facts.
