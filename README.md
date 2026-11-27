# Subnet IPAM

A local IPv4 address management app with an owner login and SQLite storage. It runs on your computer and listens only on `127.0.0.1`; it is not a hosted or team-accessible service.

## Requirements

- Node.js 22.16 or newer.
- npm (included with Node.js).

## Run

1. In PowerShell, stop the old static server with **Ctrl+C**.
2. Open PowerShell in this project folder and run:

   ```powershell
   npm start
   ```

3. Open <http://localhost:8000>.
4. On first run, create the owner username and password. Use a password with at least 12 characters.

Keep the PowerShell window open while using the app. Press **Ctrl+C** there to stop the server. On later runs, use `npm start` and sign in with the same account.

## Data and migration

The database is created at `data/ipam.sqlite`. On the first sign-in, if the database is empty, the app imports existing IPAM data from this browser's `subnet-ipam-v1` local-storage record. The original browser copy is kept as a backup. If the database already contains data, it is not overwritten by the browser copy.

Back up the `data` folder while the server is stopped. Keep the owner password safe; there is no password-reset flow. The login protects the app from other local browser sessions, but this local-only setup is not intended to be exposed to the internet or a shared network.

## Features

- Register network blocks using CIDR notation.
- Split a block into equal-sized subnets, or add a subnet individually.
- View subnets grouped under collapsible parent network blocks.
- Select and delete multiple subnets at once, including their assigned IP records after confirmation.
- Label subnets and view their assigned-address utilization.
- Record and remove IP assignments with device and owner details.
- Find an address and see its assignment, subnet, and parent network.
- Get warnings for overlapping blocks and subnets; duplicate IP assignments are rejected.
