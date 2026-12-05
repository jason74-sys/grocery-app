# Grocery List

A small phone app for planning grocery orders at Walmart, Sam's Club and Aldi (via Instacart).

- **Shopping Day:** recommends what's running out, based on how fast you use each item at any store, and how much you need. Each recommendation shows the product you last bought at each store with how many packs to get; tap one to put it on the shopping list. Tap **Ready** to get text you can hand to Claude to load the store carts. You check out yourself.
- **My Items:** each item (Eggs) holds its products at each store (Sam's 15-dozen case, Walmart 30-egg flat) with pack size, price and barcode. The app suggests items that look like the same thing at different stores so you can combine them.
- **Scan:** scan a barcode to check off a delivery or log a purchase. The barcode tells the app which product and how much you bought.
- **History:** spend by month and by store, plus a backup/restore option.

## Your data stays on the phone

The app stores everything in the phone's browser storage. Nothing about your purchases is in this repository.
The first time you open it, tap **Load items file** and pick the items file from your order history import.
Use **History > Save backup** to move your data to another phone.

## How it's built

Plain HTML, CSS and JavaScript with no build step. It's hosted on GitHub Pages and can be installed to the home screen ("Add to Home screen" in Chrome).
Barcode scanning uses the browser's built-in barcode reader (Chrome on Android). Unknown barcodes are looked up on Open Food Facts.
