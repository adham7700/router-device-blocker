# Router Device Blocker (Huawei DN8245V-56)

Local Node.js web dashboard and standalone helper module for managing connected devices, Wi-Fi MAC filtering, and Parental Control website blocking on Huawei DN8245V-56 routers.

Runs strictly on `http://127.0.0.1:3456` using built-in Node.js modules with zero external npm dependencies.

## Features

- **Device Discovery:** View connected/offline LAN and Wi-Fi devices, IP/MAC addresses, and signal/association info.
- **Wi-Fi MAC Filtering:** Block and unblock devices across 2.4 GHz (`SSID-1`) and 5 GHz (`SSID-5`).
- **Parental Control URL Filtering:** Bind devices to URL filter templates and manage blocked domains.
- **Standalone Module (`router.mjs`):** Clean, single-file module exporting `login`, `getDevices`, `blockDevice`, `unblockDevice`, `getBlockedSites`, `blockSites`, `unblockSitesForDevice`, and `logout`.

## Setup

1. Copy `.env.example` to `.env` and fill in your router credentials:
   ```env
   ROUTER_HOST=192.168.1.1
   ROUTER_USER=admin
   ROUTER_PASS=your_router_password
   PORT=3456
   ```

2. Start the local dashboard (Node.js 18+):
   ```bash
   npm start
   ```

3. Open `http://127.0.0.1:3456` in your browser.
