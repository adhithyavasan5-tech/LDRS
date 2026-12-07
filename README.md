# 💞 LDRS — Long-Distance Couple Movie Date App

> _"Break the distance, together in every moment."_

A premium full-stack web application for long-distance couples to watch movies together, video call, chat, and preserve shared memories in their private digital date space.

---

## Tech Stack

| Layer | Technology |
|---|---|
| Frontend | React 18 + Vite + Tailwind CSS |
| Backend | Node.js + Express.js |
| Real-time | Socket.io |
| Video Call | WebRTC (STUN configured; TURN service not configured) |
| Database | MongoDB Atlas + Mongoose |
| File Storage | S3-compatible object storage |
| Notifications | Firebase Admin configuration (integration inactive) |
| Auth | Email/password + JWT |

---

## Project Structure

```
LDRS/
├── client/          ← React frontend (port 5173)
├── server/          ← Express backend (port 5000)
├── .env.example     ← Environment variable template
├── package.json     ← Root workspace scripts
└── README.md
```

---

## Quick Start

### 1. Clone and install dependencies

```bash
cd LDRS
npm install          # installs root deps (concurrently)
npm run install:all  # installs server + client deps
```

### 2. Configure environment variables

```bash
# Copy the template
cp .env.example server/.env
# Fill in your values
```

Required values:
- `MONGODB_URI` — MongoDB Atlas connection string
- `JWT_SECRET` — A unique, cryptographically random secret
- `AWS_S3_BUCKET_NAME`, `AWS_REGION`, and AWS credentials (or the host's default AWS credential provider)
- `CLIENT_URL` — Frontend origin(s), used for API and bucket CORS

For Backblaze B2 or Cloudflare R2, also set `AWS_S3_ENDPOINT`. Cloudinary and Firebase variables are optional; the current upload flow uses S3-compatible storage, and push notifications are not yet wired into the application.

### 3. Start development servers

```bash
npm run dev
```

This starts:
- **Frontend** at `http://localhost:5173`
- **Backend** at `http://localhost:5000`

---

## Production Deployment (Vercel + API Host)

The Vercel configuration in `client/vercel.json` serves the client-side application and its SPA routes. The Express API and Socket.IO server are not deployed by that configuration. Deploy the `server/` application to a long-running Node.js host with WebSocket support; Vercel's static frontend deployment alone cannot provide the API or persistent Socket.IO connections.

For the Vercel project, set **Root Directory** to `client`, **Build Command** to `npm run build`, and **Output Directory** to `dist`. Set these build-time environment variables in the Vercel project settings:

```text
VITE_API_URL=https://<your-api-domain>/api
VITE_SOCKET_URL=https://<your-api-domain>
```

In the API host settings, set `CLIENT_URL=https://ldrs-blue.vercel.app` (plus any custom frontend domains), `JWT_SECRET` to a unique random secret, and the required database and S3 variables from `.env.example`. The API host must provide HTTPS and WebSocket support. Do not put database, JWT, Cloudinary, Firebase, or S3 secrets in `VITE_*` variables.

For S3-compatible direct uploads, configure bucket CORS for the exact frontend origins in `CLIENT_URL`. With the server dependencies installed and `server/.env` configured, run `npm run configure:bucket-cors --prefix server`; the command sets the required `GET`, `HEAD`, and multipart `PUT` methods and exposes the `ETag` response header. The active upload flow uses S3; Cloudinary and Firebase are optional and are not required for it.

WebRTC sends ICE server settings from the API to authenticated participants in the room. STUN is included by default; TURN is optional but required on some restrictive networks. To configure TURN, set these **server-side** variables in the API host or `server/.env` using values from your TURN provider:

```text
TURN_SERVER_URL=turn:<provider-host>:3478?transport=udp,turn:<provider-host>:3478?transport=tcp,turns:<provider-host>:5349?transport=tcp
TURN_USERNAME=<provider-issued-username>
TURN_CREDENTIAL=<provider-issued-credential>
```

Replace the example URLs with the exact transports and credentials your provider supports; omit unsupported URLs. The server accepts comma-separated `turn:` and `turns:` URLs. Keep these out of `VITE_*` variables and source control. TURN credentials are necessarily delivered to calling browsers. Do not use privileged credentials; use provider-issued short-lived credentials if you can refresh the server environment before they expire, or a restricted and rotated credential. LDRS does not mint provider credentials or provide TURN hosting. If these variables are unset or incomplete, the UI warns that TURN is unavailable and connections remain STUN-only.

The call UI reports Connected only after the peer connection reaches that state. Browser diagnostics log the selected ICE candidate types after connection; a `relay` candidate is evidence that the established path used TURN. Same-network or local development checks do not verify cross-network or TURN connectivity.

---

## API Routes

| Method | Endpoint | Description |
|--------|----------|-------------|
| POST | `/api/users/register` | Create user profile |
| POST | `/api/users/login` | Authenticate with email and password |
| GET | `/api/users/me` | Get current user |
| GET | `/api/users/:id` | Get user by ID |
| POST | `/api/rooms/create` | Create movie date room |
| POST | `/api/rooms/join` | Join a room |
| GET | `/api/rooms/:code` | Get room by code |
| GET | `/api/couple/profile` | Get couple profile |
| PUT | `/api/couple/profile` | Update couple profile |
| GET | `/api/couple/watchlist` | Get watchlist |
| POST | `/api/couple/watchlist` | Add to watchlist |
| GET | `/api/history` | Get watch history |
| POST | `/api/history` | Add history entry |

---

## Socket.io Events

| Event | Direction | Description |
|-------|-----------|-------------|
| `room:join` | Client → Server | Join a room |
| `room:leave` | Client → Server | Leave a room |
| `room:locked` | Server → Client | Room is now full |
| `playback:play` | Both | Sync play |
| `playback:pause` | Both | Sync pause with reason |
| `playback:seek` | Both | Sync seek position |
| `playback:volume` | Both | Sync volume |
| `chat:message` | Both | Send/receive message |
| `chat:typing` | Both | Typing indicator |
| `chat:reaction` | Both | Emoji reaction |
| `call:offer` | Client → Partner | WebRTC offer |
| `call:answer` | Client → Partner | WebRTC answer |
| `call:ice-candidate` | Both | ICE candidate |
| `call:ice-config` | Client → Server | Get room-authorized STUN/TURN configuration |
| `call:restart-request` | Client → Partner | Ask the offerer to restart ICE |
| `call:retry-request` | Client → Partner | Ask the offerer to start a new negotiation |
| `call:end` | Both | End the active call session |

---

## User Flow

```
Landing Page
    ↓
Create Profile (Email, Password, Name, Gender, Age)
    ↓
Home Dashboard
    ↓
Create Room / Join Room
    ↓
Watch Together (75% movie / 25% communication)
```

---

## Environment Variables

See `.env.example` for all required variables. **Never commit your `.env` file.**

---

## Development Phases

- **Phase 1** ✅ Foundation (current)
- **Phase 2** ⏳ Movie Player & Sync
- **Phase 3** ⏳ WebRTC Video Call & Chat
- **Phase 4** ⏳ Couple Features & Notifications
