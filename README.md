# Family Quizduell / WohnzimmerQuiz (Local Network Multiplayer Game)

A multiplayer quiz application designed for local network deployment. It provides a centralized administrative dashboard to run the game, a dedicated read-only TV display with an offline QR code for joining, and supports up to **8 players** (2–8) from their own devices. "Vibe coded" for a family event. :)

## Features

- **Real-Time Synchronization**: Uses Socket.IO for low-latency bidirectional communication between the server, players, admin dashboard, and TV display.
- **Up to 8 Players**: Supports 2–8 participants with customizable names, persistent cumulative points, and win tracking across sessions.
- **Dedicated TV Show Display (`/tv`)**: Read-only big-screen view featuring an auto-detected LAN join URL, offline SVG QR code, live question/timer view, and results reveal.
- **Easy Joining (`/join`)**: Zero-dependency QR code generation (`qr.js`) and a dedicated join portal so players can pick their slot and enter a name right from their phones.
- **Administrative Control (`/admin`)**: Three-tab dashboard (**Aktuelles Spiel**, **Statistiken**, **Einstellungen**) for session setup, category filtering, manual score adjustments, custom question creation, live `questions.csv` reloads, and soft/hard resets.
- **Host Rescue Controls**: Pause/resume the timer, extend the timer by +10 seconds, skip questions (with fallback to another active category if exhausted), skip the active player's turn, restart the current round, or end the game early.
- **Configurable Rules & Themes**: Customize total rounds (1–15), questions per round (1–10), question duration (5–120 s), optional double points in the final round, and visual themes (`normal` or `christmas`).
- **Tie-Breaker ("Stechen")**: Automatically detects tied leaders at game over and lets the host start a sudden-death tie-breaker or confirm a shared win.
- **Fair Play & Reconnect Recovery**: Answer options are shuffled server-side and correct answers are never sent until reveal. If an eligible unanswered player disconnects mid-question, the timer pauses automatically. Reconnecting players, admins, and TV displays seamlessly resume the active phase.
- **Dynamic Category Allocation & Persistence**: Tracks asked questions and used categories in SQLite (`quiz.db`) to prevent repetition and recover session state after a server restart.

---

## Setup and Installation

### Prerequisites
- [Node.js](https://nodejs.org/) (Version 16.x or newer is recommended)
- `npm` (Included with Node.js)

### Installation
1. Clone or download this repository.
2. Navigate to the project directory in your terminal:
   ```bash
   cd quizduell
   ```
3. Install the required dependencies:
   ```bash
   npm install
   ```

### Running the Server
Start the application server using:
```bash
npm start
```
On startup, the server initializes/migrates `quiz.db`, ingests new entries from `questions.csv` (deduplicating via a unique index), and listens on port `3000` (configurable via the `PORT` environment variable).

### Running Tests
Run the Jest test suite (`server.test.js` and `core-flow.test.js`) with:
```bash
npm test
```

---

## Usage Guide

### Connecting Clients
Once the server is running on a host machine within the local network (e.g., `192.168.1.50`), devices on the same network can open:
- **Player Join Portal**: `http://localhost:3000/join` (also the default redirect target of `/`)
- **TV Show Display**: `http://localhost:3000/tv` (displays the scannable QR code pointing to your LAN `/join` URL)
- **Admin Dashboard**: `http://localhost:3000/admin`
- **Direct Player Client**: `http://localhost:3000/player/1` through `http://localhost:3000/player/8`

### Game Initialization
1. Open the **Admin Dashboard** and switch to the **Einstellungen** (Settings) tab.
2. Configure the player count (2–8), player names, active categories, round/question/timer settings, final-round double points, and theme (`normal` or `christmas`).
3. Click **Spiel starten** to begin the session.

### Game Flow
By default, a session consists of **5 rounds**, **3 questions per round**, a **20-second** timer per question, and **double points in the final round**.
1. **Category Selection**: The active player chooses from 3 randomized categories filtered by active categories and remaining unplayed questions.
2. **Question Phase**: The admin starts the question. Answers are shuffled and players submit their choice before the timer expires.
3. **Results**: Once the timer ends or all eligible connected players have answered, the server reveals the correct answer, awards points (1 pt normally, 2 pts in a double-points final round), and commits progress to SQLite.
4. **Progression**: The admin advances to the next question, next round/player turn, or final scoreboard.
5. **Tie-Breaker ("Stechen")**: If multiple players tie for first place at `GAME_OVER`, the host can trigger a tie-breaker question (only tied players can answer) or confirm the tie to record co-winners.

### Resets
- **Soft Reset**: Ends the current session and resets round scores to `0` while keeping asked question history, player names, wins, total points, settings, and active categories.
- **Hard Reset**: Clears asked questions, resets all player scores/wins/total points/names, resets game metadata, and notifies connected players to return to `/join`.

---

## Technical Overview

### Technology Stack
- **Backend**: Node.js, Express (`^5.3.0`)
- **WebSockets**: Socket.IO (`^4.8.4`)
- **Database**: SQLite via `better-sqlite3` (`^13.2.0`)
- **CSV Parsing**: `csv-parser` (`^3.2.1`)
- **QR Code Generation**: Zero-dependency ISO/IEC 18004 SVG generator (`qr.js`, byte mode, EC Level M, versions 1–6)
- **Frontend**: Vanilla JavaScript, modular CSS themes (`base.css`, `theme-normal.css`, `theme-christmas.css`), `theme-ui.js`, and Chart.js (dashboard visualization)
- **Testing**: Jest (`^30.5.2`), `socket.io-client`

### HTTP Endpoints
| Route | Description |
| --- | --- |
| `/` | Redirects to `/join` |
| `/join` | Player join portal |
| `/tv` | Read-only TV show display |
| `/admin` | Admin dashboard |
| `/player/:id` | Player client (`1`–`8`) |
| `/api/network-info` | JSON payload with detected LAN IP, port, `/join` URL, and inline QR SVG |
| `/api/qr.svg` | Raw `image/svg+xml` QR code for the LAN `/join` URL |

### System Architecture
The application uses a hybrid state model to balance real-time responsiveness with persistence:
- **In-Memory State (`gameState`)**: Manages high-frequency data such as active countdown timers, pause state, socket connections, displays, tie-breaker state, and preliminary player answers.
- **SQLite Persistence (`quiz.db`)**: Stores cumulative scores, total points, wins, player names, asked questions, active categories, serialized settings (`settings_json`), and round metadata.

### Database Schema
- **`questions`**: Populated from `questions.csv` and custom admin entries, deduplicated by a unique index on `(category, question)`.
- **`players`**: Pre-populated rows for player IDs `1` through `8` storing `score`, `name`, `wins`, and `total_points`.
- **`asked_questions`**: Archives IDs of played (or skipped) questions so they are not repeated.
- **`game_meta`**: Single-row table tracking `current_round`, `active_player_turn`, `current_category`, `current_question_in_round`, `number_of_players`, `status`, `used_categories`, `settings_json`, and `active_categories`.

### Question Inventory
Questions are loaded from `questions.csv` (and can be reloaded live from the admin dashboard). The CSV file uses the following header structure:
`"Kategorie","Frage","Richtige Antwort","Falsche Antwort 1","Falsche Antwort 2","Falsche Antwort 3"`
- The third column is always the correct answer; the server shuffles all four answer options before sending a question to clients.

### Project Structure
```text
├── server.js            # Express + Socket.IO server and game state machine
├── db.js                # SQLite schema, migrations, CSV import, and queries
├── qr.js                # Zero-dependency SVG QR code generator
├── questions.csv        # Quiz question bank
├── server.test.js       # Server tests
├── core-flow.test.js    # Core gameplay flow tests
└── public/
    ├── admin.html       # Admin dashboard
    ├── join.html        # Player join portal
    ├── player.html      # Player client
    ├── tv.html          # TV show display
    ├── css/
    │   ├── base.css
    │   ├── theme-normal.css
    │   └── theme-christmas.css
    └── js/
        └── theme-ui.js  # Theme icons, palettes, and decorative effects
```
