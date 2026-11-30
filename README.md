# Grocery List

A small phone app for planning grocery orders at Walmart, Sam's Club and Aldi (via Instacart).

- **Shopping Day:** suggests what's due based on how often you buy each item. Edit the list, then tap **Ready** to get text you can hand to Claude to load the store carts. You check out yourself.
- **My Items:** every item you usually buy, with store, price, barcode and how often you buy it.
- **Scan:** scan a barcode with the phone camera to check off a delivery, log a purchase, or add a new item.
- **History:** spend by month and by store, plus a backup/restore option.

## Your data stays on the phone

The app stores everything in the phone's browser storage. Nothing about your purchases is in this repository.
The first time you open it, tap **Load items file** and pick the items file from your order history import.
Use **History > Save backup** to move your data to another phone.

## How it's built

Plain HTML, CSS and JavaScript with no build step. It's hosted on GitHub Pages and can be installed to the home screen ("Add to Home screen" in Chrome).
Barcode scanning uses the browser's built-in barcode reader (Chrome on Android). Unknown barcodes are looked up on Open Food Facts.
