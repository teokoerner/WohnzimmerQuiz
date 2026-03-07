# Family Quizduell (Local Network Multiplayer Game)

A multiplayer quiz application designed for local network deployment. It provides a centralized administrative dashboard to manage game progression and supports up to four individual client connections for participants. "Vibe coded" for a family event. :) 

## Features

- **Real-Time Synchronization**: Utilizes Socket.IO for low-latency bidirectional communication between the server and clients.
- **Administrative Control**: The dashboard enables initialization of sessions, category filtering, manual score adjustments, and state management.
- **Dynamic Category Allocation**: Implements a tracking mechanism for used questions and categories to prevent repetition across multiple sessions.
- **State Persistence**: Periodically commits the active game state to a SQLite database, ensuring rounds can resume automatically in the event of a server disruption.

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
Upon execution, the server will initialize a local SQLite database (`quiz.db`), ingest questions from `questions.csv`, and commence listening on port `3000`.

---

## Usage Guide

### Connecting Clients
Once the server is running on a host machine within the local network (e.g., `192.168.1.50`), participants can connect via a web browser.
- **Admin Dashboard**: `http://localhost:3000/admin` (or `http://192.168.1.50:3000/admin` from a secondary device on the same network).
- **Player Clients**: Navigate to `http://localhost:3000/player/1` through `http://localhost:3000/player/4`.

### Game Initialization
1. Access the **Admin Dashboard** and proceed to the **Einstellungen** (Settings) tab.
2. Select the intended number of participating players from the dropdown menu.
3. Configure the active question categories.
4. Click **Spiel starten** to initialize the session.

### Game Flow
A standard session consists of 5 rounds, with 3 questions per round.
1. **Category Selection**: The active player is presented with 3 randomized categories to choose from, filtered by question availability.
2. **Question Phase**: The administrator broadcasts the question. Players have a 20-second window to submit their answers.
3. **Results**: Following the expiration of the timer or submission by all players, the system resolves the results, allocates points, and updates the global leaderboard.
4. **Progression**: The administrator transitions the state to the next phase, either proceeding to the next question or shifting the turn to the subsequent player.

---

## Technical Overview

### Technology Stack
- **Backend**: Node.js, Express.js
- **WebSockets**: Socket.IO
- **Database**: SQLite3 (`better-sqlite3`)
- **Frontend**: Vanilla JavaScript, CSS, Chart.js (Dashboard visualization)

### System Architecture
The application employs a hybrid approach to state management to balance read/write operations and real-time performance requirements:
- **In-Memory State (`gameState`)**: High-frequency data, including the 20-second countdown timers, active socket connections, and preliminary player answers, are managed exclusively in Node.js memory.
- **SQLite Persistence (`quiz.db`)**: Critical state metrics, such as cumulative player scores, global question history, and round metadata, are committed to the SQLite database via a transaction exclusively at the conclusion of each question.

### Database Schema
- **`questions`**: Populated autonomously from `questions.csv` during the initial launch sequence.
- **`players`**: Maintains the persistent cumulative score for player IDs 1 through 4.
- **`asked_questions`**: Archives the IDs of questions that have been utilized to ensure uniqueness in future sessions.
- **`game_meta`**: A single-row table tracking the active round, active player turn, and categories utilized within the current session to facilitate crash recovery and subsequent category filtering.

### Question Inventory
Questions are parsed and loaded into the database from `questions.csv`. The CSV file must adhere to the following header structure:
`Category, Question, Option0, Option1, Option2, Option3, CorrectIndex`
- `CorrectIndex` is an integer from `0` to `3` denoting the index of the correct option.
