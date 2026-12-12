<div align="center">

# 🎙️ MeetScribe

### **Enterprise-Grade AI Meeting Assistant, Multilingual Translation & Intelligence Platform**

*Autonomous Google Meet bot, 99+ language real-time speech translation into English via Groq Whisper, executive-grade AI summaries, cross-meeting RAG intelligence, Docker containerization, and structured observability.*

[![CI/CD Pipeline](https://img.shields.io/github/actions/workflow/status/saikiran9346/Meet-Scribe/ci.yml?branch=master&style=for-the-badge&logo=github-actions&label=CI%2FCD)](https://github.com/saikiran9346/Meet-Scribe/actions)
[![Docker](https://img.shields.io/badge/Docker-Containerized-2496ED?style=for-the-badge&logo=docker&logoColor=white)](https://www.docker.com/)
[![React](https://img.shields.io/badge/React-18-61DAFB?style=for-the-badge&logo=react&logoColor=black)](https://reactjs.org/)
[![Node.js](https://img.shields.io/badge/Node.js-18+-339933?style=for-the-badge&logo=node.js&logoColor=white)](https://nodejs.org/)
[![Express](https://img.shields.io/badge/Express-4.18-000000?style=for-the-badge&logo=express&logoColor=white)](https://expressjs.com/)
[![Firebase](https://img.shields.io/badge/Firebase_Firestore-FFCA28?style=for-the-badge&logo=firebase&logoColor=black)](https://firebase.google.com/)
[![Groq Whisper](https://img.shields.io/badge/Groq_Whisper_v3-Multilingual_STT-F05A28?style=for-the-badge)](https://groq.com/)
[![Groq LLaMA](https://img.shields.io/badge/Groq_LLaMA_3.3-Ultra--Fast_LLM-F05A28?style=for-the-badge)](https://groq.com/)
[![Winston](https://img.shields.io/badge/Winston-Structured_JSON_Logging-59666C?style=for-the-badge)](https://github.com/winstonjs/winston)
[![Jest](https://img.shields.io/badge/Tested_with-Jest_&_Supertest-C21325?style=for-the-badge&logo=jest&logoColor=white)](https://jestjs.io/)

[Features](#-key-features) • [Architecture](#-architecture) • [Docker Quick Start](#-docker-quick-start) • [Local Setup](#-local-quick-start) • [Observability](#-structured-logging--observability) • [API Reference](#-api-reference)

---

</div>

## 📌 Overview

**MeetScribe** is a production-ready meeting intelligence platform designed to eliminate manual note-taking, break multilingual barriers, and turn team conversations into structured, searchable organizational knowledge.

Powered by an autonomous **Puppeteer** browser bot, MeetScribe joins Google Meet sessions, captures low-latency 16kHz PCM16 WebRTC tab audio, filters noise via **Adaptive RMS + ZCR Voice Activity Detection (VAD)** with **silence-triggered endpointing**, and streams speech utterances to **Groq Whisper Large-v3 (`whisper-large-v3`)** with rolling context prompting to translate speech from **99+ languages directly into fluent English in real time**.

Upon session completion, an AI intelligence engine runs single-pass or **Map-Reduce chunked summarization** (for long meetings) to synthesize executive summaries, decision logs, priority-tagged action items, speaker contribution breakdowns, and sentiment analytics. Meetings persist safely in **Firebase Firestore** (starting as crash-safe `draft` records before explicit saving), backed by **Unicode-safe paginated PDF exports**, **explicitly opt-in public share links**, **Firestore-persisted per-meeting AI chat**, and a **Hybrid BM25 + TF-IDF + RRF Cross-Meeting RAG Assistant** on the dashboard.

The entire platform is secured with **strict multi-tenant Firebase Auth & Socket.IO room authorization**, containerized with **Docker & Docker Compose**, verified by **48 Jest & Supertest automated tests** via **GitHub Actions CI/CD**, and monitored with **Winston structured JSON logging and distributed trace correlation IDs**.

---

## ✨ Key Features

| Feature | Description |
| :--- | :--- |
| 🤖 **Meet Bot & WebRTC Hook** | Puppeteer bot auto-detects system browsers (Chrome, Brave, Edge), hooks `RTCPeerConnection` audio tracks in an isolated temp profile, and auto-cleans processes/profiles on exit or crash. |
| 🎙️ **Adaptive VAD & Endpointing** | Adaptive RMS + Zero-Crossing Rate (ZCR) noise-floor tracking and silence-triggered endpointing (500ms trailing silence flush, pre-roll, 6s overlap tail) avoid chopping words mid-sentence. |
| 🌐 **99+ Multilingual Speech Translation** | Speaks in **Hindi, Telugu, Tamil, Spanish, French, German, Japanese, Chinese, Arabic, or Hinglish**? Groq Whisper translates speech **directly into clean English** with rolling context prompting and hallucination filtering. |
| 🧠 **Hybrid Cross-Meeting RAG** | **BM25 + TF-IDF Cosine Similarity + Reciprocal Rank Fusion (RRF)** retrieves top-$K$ relevant summary and verbatim transcript passages across saved meetings with source citations. |
| 📑 **Map-Reduce Long-Meeting Summaries** | Automatically switches to chunked **Map-Reduce** summarization for long transcripts (`>14k` chars) with strict JSON schema normalization and `429` exponential backoff. |
| 💬 **Persisted Sliding-Window Chat** | Per-meeting AI chatbot persists conversation history in Firestore across restarts, bounds LLM context to a sliding window, and falls back to RAG chunks on huge transcripts. |
| 🔒 **Multi-Tenant Auth & Socket Isolation** | Enforced Firebase ID token verification on all REST endpoints and Socket.IO handshakes, strict `userId` Firestore scoping, and automatic reconnect transcript backfill. |
| 📄 **Unicode-Safe Wrapped PDFs** | Generates multi-page A4 PDF reports on the fly using `pdf-lib` with WinAnsi Unicode sanitization and proper word wrapping for long tasks and titles. |
| 🔗 **Opt-In Public Share Links** | Meetings remain private until the owner generates a share link (`isShared: true`), opening a read-only `/share/:sessionId` view without requiring login. |
| 🐳 **Docker & GitHub Actions CI** | Backend image with bundled Chromium + Alpine Nginx frontend image, validated alongside **48 Jest & Supertest tests** on every push/PR to `master`. |
| 📊 **Structured JSON Logging & Tracing** | Enterprise Winston logger emitting standardized JSON with `timestamp`, `level`, `traceId`, `action`, and latency metrics (`X-Trace-Id` response headers). |

---

## 🏗️ Architecture

```mermaid
flowchart TD
    subgraph Client ["Frontend Layer (React 18)"]
        DASH["Dashboard & Global RAG Chat"]
        SESS["Live Session & Reconnect Backfill"]
        SUM["Meeting Summary & Local Chat"]
        WS_C["Authenticated Socket.IO Client"]
    end

    subgraph Server ["Backend Core (Node.js & Express)"]
        API["REST API Router (Strict Auth)"]
        LOG["Winston Structured Logger (Trace IDs)"]
        WS_S["Authenticated Socket.IO Server"]
        BOT["Puppeteer Meet Bot"]
        VAD["Adaptive VAD & Silence Endpointing"]
        WHISPER_ENG["Groq Whisper Translation Pipeline"]
        LLM_ENG["Groq LLaMA + Map-Reduce Engine"]
        RAG["Hybrid BM25 + TF-IDF + RRF RAG"]
        STORE["Storage Service (Firestore + Drafts)"]
        PDF["Unicode-Safe PDF Generator (pdf-lib)"]
    end

    subgraph ExternalCloud ["Cloud & AI Services"]
        GM["Google Meet WebRTC Stream"]
        GROQ["Groq Cloud API (Whisper v3 & LLaMA 3.3)"]
        FS["Firebase Firestore Database"]
        FA["Firebase Authentication"]
    end

    GM -->|"Incoming Audio Tracks"| BOT
    BOT -->|"16kHz PCM16 Chunks"| VAD
    VAD -->|"Silence-Endpointed Speech"| WHISPER_ENG
    WHISPER_ENG -->|"WAV + Prompt Context"| GROQ
    GROQ -->|"Real-Time English Transcript"| WHISPER_ENG
    WHISPER_ENG -->|"Live Transcript Events"| WS_S
    WS_S -->|"transcript-update & summary-ready"| WS_C
    WS_C --> SESS
    SESS -->|"Reconnect Backfill & Stop"| API

    API -->|"Full Transcript on Stop"| LLM_ENG
    LLM_ENG -->|"Single-Pass / Map-Reduce JSON"| GROQ
    GROQ -->|"Structured Summary JSON"| LLM_ENG
    API -->|"Persist Draft / Saved / Chat History"| STORE
    STORE -->|"Read / Write Meetings"| FS

    DASH -->|"POST /api/chat/global"| API
    SUM -->|"POST /api/meetings/:id/chat"| API
    API -->|"Load Meetings / History"| STORE
    LLM_ENG -->|"Retrieve Top-K Passages"| RAG
    RAG -->|"Ranked Chunks"| LLM_ENG
    LLM_ENG -->|"Grounded Prompts"| GROQ

    API -->|"Generate PDF"| PDF
    API -.->|"Trace ID Logging"| LOG
    DASH -->|"Firebase ID Token"| FA
    API -->|"Verify Bearer Token"| FA
    WS_S -->|"Verify Socket Token"| FA
```

---

## 🛠️ Tech Stack

### **Frontend**
- **Framework**: React 18, JavaScript (ES6+)
- **Routing**: React Router DOM v6
- **Real-Time Client**: Socket.IO Client
- **Authentication**: Firebase Client SDK (Email/Password, Google Sign-In)
- **Styling**: Vanilla CSS (Custom Glassmorphism Design System, Responsive Grid/Flexbox)

### **Backend**
- **Runtime**: Node.js (v18+) & Express.js
- **Browser Automation**: Puppeteer (Auto-detects Chrome, Brave, and Edge on Windows/Linux/macOS; hooks `RTCPeerConnection`, captions `MutationObserver`, and `[data-self-name]`)
- **Audio Processing**: 16kHz Mono PCM16 conversion, Adaptive RMS + ZCR VAD, Silence-Triggered Endpointing, 44-byte in-memory RIFF/WAV encoding
- **Speech-to-Text & Translation**: Groq Whisper Large-v3 (`whisper-large-v3` via `/v1/audio/translations`) with rolling context prompting and hallucination filtering
- **Language Models & RAG**: Groq Cloud (`llama-3.3-70b-versatile`, `llama-3.1-8b-instant`) via direct REST client with dynamic `/v1/models` discovery, `429` exponential backoff, Map-Reduce summarization, and Hybrid BM25 + TF-IDF + RRF RAG (`ragService.js`)
- **Database**: Firebase Admin SDK & Google Cloud Firestore
- **Document Generation**: `pdf-lib`
- **Observability**: Winston v3 structured JSON logger with correlation IDs
- **Testing**: Jest & Supertest integration test suite
- **Networking**: WebSockets (`ws`), Socket.IO, CORS

### **DevOps & Infrastructure**
- **Containerization**: Docker, Docker Compose, Multi-Stage Builds
- **CI/CD Pipeline**: GitHub Actions (linting, automated testing, Docker build verification)
- **Deployment**: AWS EC2 (Free Tier) with Nginx reverse proxy, Netlify (Frontend)

---

## 🐳 Docker Quick Start

Run the entire MeetScribe stack (Backend with Chromium + Frontend with Nginx) in a single command:

```bash
# 1. Clone repository
git clone https://github.com/saikiran9346/Meet-Scribe.git
cd Meet-Scribe

# 2. Place your serviceAccount.json in project root
# (Obtained from Firebase Console -> Project Settings -> Service Accounts)

# 3. Create backend/.env file with your Groq API Key
cat > backend/.env << 'EOF'
PORT=8080
FRONTEND_URL=http://localhost:3000
GROQ_API_KEY=your_groq_api_key_here
HEADLESS=true
EOF

# 4. Build and run containers
docker compose up --build
```

- **Frontend**: Accessible at `http://localhost:3000`
- **Backend**: Accessible at `http://localhost:8080` (Health check: `http://localhost:8080/health`)

To stop:
```bash
docker compose down
```

---

## 💻 Local Quick Start

### Prerequisites
- **Node.js**: v18.0.0 or higher ([Download Node.js](https://nodejs.org/))
- **Google Chrome** (or Brave / Edge) installed
- **API Keys & Accounts** (100% Free):
  - [Groq Cloud](https://console.groq.com/) (Free API key — no credit card needed)
  - [Firebase Console](https://console.firebase.google.com/) (Free project with Firestore enabled)

### Step 1: Clone Repository
```bash
git clone https://github.com/saikiran9346/Meet-Scribe.git
cd Meet-Scribe
```

### Step 2: Configure Backend
```bash
cd backend
npm install
```

Create `backend/.env`:
```env
PORT=8080
FRONTEND_URL=http://localhost:3000
GROQ_API_KEY=gsk_your_groq_api_key_here
HEADLESS=false
```
Place your Firebase Service Account file in the project root as `serviceAccount.json`.

### Step 3: Configure Frontend
```bash
cd ../frontend
npm install
```

Create `frontend/.env`:
```env
REACT_APP_API_URL=http://localhost:8080
REACT_APP_FIREBASE_API_KEY=your_firebase_api_key
REACT_APP_FIREBASE_AUTH_DOMAIN=your_project.firebaseapp.com
REACT_APP_FIREBASE_PROJECT_ID=your_project_id
REACT_APP_FIREBASE_STORAGE_BUCKET=your_project.firebasestorage.app
REACT_APP_FIREBASE_MESSAGING_SENDER_ID=your_sender_id
REACT_APP_FIREBASE_APP_ID=your_app_id
```

### Step 4: Run Services

**Terminal 1 (Backend)**:
```bash
cd backend
npm start
```
*Backend runs on `http://localhost:8080`.*

**Terminal 2 (Frontend)**:
```bash
cd frontend
npm start
```
*Frontend opens at `http://localhost:3000`.*

---

## 📊 Structured Logging & Observability

MeetScribe implements enterprise-grade structured JSON logging powered by **Winston**:

- **Trace Correlation IDs**: Every HTTP request receives an incoming `X-Request-Id` or generates a UUID `traceId`. All logs emitted during a request or meeting session share the exact same `traceId`.
- **Response Headers**: Responses include the `X-Trace-Id` header so frontend clients can correlate their requests directly with server logs.
- **Latency Tracking**: Express middleware automatically records request duration in milliseconds upon completion.

### Sample Structured Log Line:
```json
{
  "timestamp": "2026-09-09T10:30:15.123Z",
  "level": "info",
  "message": "GET /health 200 (3ms)",
  "traceId": "d3b07384-d113-4696-9812-850f12d5d713",
  "action": "http_request_complete",
  "service": "meetscribe-backend",
  "statusCode": 200,
  "durationMs": 3
}
```

---

## 🧪 Testing

MeetScribe includes **4 automated unit & integration test suites (48 tests)** running via **Jest** and **Supertest**:

```bash
cd backend
npm test
```

### What is Tested:
- **Audio Pipeline 2.0 (`audioPipeline.test.js`)**: 44-byte RIFF/WAVE header structure, RMS/ZCR DSP metrics, adaptive noise floor tracking, hallucination/loop filtering, silence-triggered endpointing, max-duration overlap splitting, and `flushPending()`.
- **AI Engine 2.0 (`aiEngine.test.js`)**: Hybrid BM25 + TF-IDF + RRF chunk retrieval & token budgets, JSON schema normalization, Map-Reduce long-transcript summarization, and Firestore-persisted sliding-window chat history.
- **API, Security & PDFs (`api.test.js`)**: `401` auth enforcement, cross-user multi-tenant isolation, draft-to-saved lifecycle, explicit opt-in share gating, legacy flat-doc normalization, Unicode-safe wrapped PDF generation, and full `bot/start -> bot/stop -> draft -> save` flow.
- **Structured Logger (`logger.test.js`)**: Winston JSON formatting, child trace loggers, and `X-Trace-Id` HTTP header propagation.
- **CI-Safe In-Memory Firestore**: Deterministic tests execute in CI environments without live Firebase credentials.

---

## 📡 API Reference

### **Bot Automation**
| Method | Endpoint | Description |
| :--- | :--- | :--- |
| `POST` | `/api/bot/start` | Launch Puppeteer bot and navigate to Google Meet URL |
| `POST` | `/api/bot/stop` | Leave call, finalize transcript, and generate executive summary |
| `GET` | `/api/bot/transcript/:sessionId` | Retrieve real-time in-memory transcript for an active call |

### **Meetings & Firestore Persistence**
| Method | Endpoint | Description |
| :--- | :--- | :--- |
| `GET` | `/api/meetings` | List all saved meetings for the authenticated user |
| `GET` | `/api/meetings/:sessionId` | Get complete meeting data (overview, decisions, action items, transcript) |
| `POST` | `/api/meetings/:sessionId/save` | Persist temporary meeting data permanently to Firestore |
| `DELETE` | `/api/meetings/:sessionId` | Delete meeting record from Firestore |

### **AI Chatbots (Per-Meeting & Global RAG)**
| Method | Endpoint | Description |
| :--- | :--- | :--- |
| `POST` | `/api/meetings/:sessionId/chat` | Chat with AI about a specific meeting's transcript |
| `GET` | `/api/meetings/:sessionId/chat` | Get conversation history for a specific meeting |
| `POST` | `/api/chat/global` | **Cross-Meeting RAG**: Ask questions across all saved meetings with citations |

### **Export & Sharing**
| Method | Endpoint | Description |
| :--- | :--- | :--- |
| `GET` | `/api/meetings/:sessionId/pdf/download` | Stream and download generated PDF document |
| `POST` | `/api/meetings/:sessionId/share` | Generate public read-only report URL |
| `GET` | `/api/share/:sessionId` | Public unauthenticated endpoint to view shared summary |

---

## 📂 Project Structure

```
meet-scribe/
├── .github/
│   └── workflows/
│       └── ci.yml                      # GitHub Actions CI/CD pipeline
├── backend/
│   ├── __tests__/                      # Jest & Supertest automated test suite (48 tests)
│   │   ├── aiEngine.test.js            # Hybrid RAG, Map-Reduce & chat persistence tests
│   │   ├── api.test.js                 # REST API, auth isolation, PDF & lifecycle tests
│   │   ├── audioPipeline.test.js       # Adaptive VAD, WAV & silence endpointing tests
│   │   └── logger.test.js              # Structured logger & trace ID unit tests
│   ├── bot/
│   │   ├── audioPipeline.js            # Adaptive RMS+ZCR VAD, endpointing & WAV encoding
│   │   └── meetBot.js                  # Puppeteer bot, WebRTC hook & Groq Whisper loop
│   ├── middleware/
│   │   └── auth.js                     # Firebase Admin SDK, Socket auth & CI mock Firestore
│   ├── routes/
│   │   └── api.js                      # Authenticated REST routes with trace logging
│   ├── services/
│   │   ├── langchainService.js         # Groq REST client, Map-Reduce & chat orchestration
│   │   ├── ragService.js               # Hybrid BM25 + TF-IDF + RRF retrieval engine
│   │   └── storageService.js           # Firestore CRUD, legacy normalizer & Unicode-safe PDF
│   ├── utils/
│   │   └── logger.js                   # Winston structured logger & request tracing
│   ├── app.js                          # Express app export for testing
│   ├── server.js                       # HTTP server, authenticated Socket.IO & /api/share
│   ├── Dockerfile                      # Backend container with system Chromium
│   ├── .dockerignore
│   └── package.json
├── frontend/
│   ├── src/
│   │   ├── components/
│   │   │   ├── BotControl.jsx          # Meeting launcher widget
│   │   │   ├── GlobalMeetingChatbot.jsx# Cross-meeting RAG AI assistant
│   │   │   ├── LiveTranscript.jsx      # Real-time streaming transcript view
│   │   │   ├── MeetingChatbot.jsx      # Per-meeting deep-dive chatbot
│   │   │   └── Navbar.jsx              # Header & authentication navigation
│   │   ├── context/
│   │   │   └── AuthContext.jsx         # Firebase user authentication state
│   │   ├── pages/
│   │   │   ├── Dashboard.jsx           # Main dashboard with pagination (5/page)
│   │   │   ├── Session.jsx             # Live recording & reconnect transcript backfill
│   │   │   ├── Summary.jsx             # Tabbed executive meeting report, Save & PDF
│   │   │   ├── Share.jsx               # Public opt-in read-only share view
│   │   │   └── Login.jsx               # User authentication
│   │   ├── styles/
│   │   │   └── main.css                # Glassmorphic design system
│   │   ├── firebase.js                 # Firebase client SDK initialization
│   │   └── App.jsx                     # Route configuration
│   ├── Dockerfile                      # Multi-stage frontend container with Nginx
│   ├── nginx.conf                      # Nginx SPA routing configuration
│   ├── .dockerignore
│   └── package.json
├── docker-compose.yml                  # Docker Compose orchestration
├── DEPLOYMENT-GUIDE.md                 # Complete AWS EC2 & Netlify deployment guide
├── serviceAccount.json                 # Firebase Admin credentials (git ignored)
├── README.md
└── .gitignore
```

---

## 🔒 Security & Privacy

- **Protected Credentials**: Protected via `.gitignore`. Service accounts, private keys, and `.env` files are never tracked in version control.
- **Ephemeral Sandbox**: Each browser bot instance operates in an isolated temporary profile that is automatically purged on exit, timeout, or unexpected browser disconnect.
- **Strict Auth & Multi-Tenant Isolation**: All `/api/*` endpoints and Socket.IO room joins require verified Firebase ID tokens and enforce strict `userId` ownership across active sessions, drafts, saved meetings, PDFs, and chat history.
- **Opt-In Public Sharing**: `/api/share/:sessionId` only serves meetings explicitly marked `isShared: true` by their owner.
- **CI Safety**: Automated CI tests utilize an offline in-memory Firestore stub (`CI=true`), ensuring zero external network leaks or credential dependencies.

---

## 📜 License

This project is open-source and available under the **MIT License**.
