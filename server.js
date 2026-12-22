const express = require('express');
const http = require('http');
const os = require('os');
const { Server } = require('socket.io');
const path = require('path');
const db = require('./db.js');
const { generateQrSvg } = require('./qr.js');

const app = express();
const server = http.createServer(app);
const io = new Server(server);

const PORT = process.env.PORT || 3000;
const MAX_PLAYERS = db.MAX_PLAYERS || 8;

function createInitialPlayers() {
    const players = {};
    for (let i = 1; i <= MAX_PLAYERS; i++) {
        players[i] = {
            connected: false,
            score: 0,
            totalPoints: 0,
            wins: 0,
            socketId: null,
            currentAnswer: null,
            name: `Spieler ${i}`
        };
    }
    return players;
}

// Global game state
const gameState = {
    status: 'WAITING_FOR_PLAYERS',
    numberOfPlayers: 4,
    activePlayerTurn: 1,
    currentRound: 1,
    currentQuestionInRound: 0,
    currentCategory: null,
    usedCategories: [],
    activeCategories: [],
    currentCategories: [],
    players: createInitialPlayers(),
    admin: { connected: false, socketId: null },
    displays: new Set(),
    currentQuestion: { id: null, text: '', options: [], correctIndex: -1 },
    timerTimeLeft: 0,
    timerPaused: false,
    timerIntervalId: null,
    isTieBreaker: false,
    tieBreakerPlayers: [],
    tieConfirmed: false,
    winRecorded: false,
    lastRoundStandings: [],
    lastRevealPayload: null,
    settings: {
        totalRounds: 5,
        questionsPerRound: 3,
        questionDuration: 20,
        doubleFinalRound: true,
        theme: 'normal',
        christmasTheme: false
    }
};

// Serve static assets from 'public' directory
app.use(express.static(path.join(__dirname, 'public')));

// Client routing
app.get('/', (req, res) => {
    res.redirect('/join');
});

app.get('/join', (req, res) => {
    res.set('Cache-Control', 'no-store');
    res.sendFile(path.join(__dirname, 'public', 'join.html'));
});

app.get('/tv', (req, res) => {
    res.set('Cache-Control', 'no-store');
    res.sendFile(path.join(__dirname, 'public', 'tv.html'));
});

app.get('/player/:id', (req, res) => {
    const id = parseInt(req.params.id, 10);
    if (id >= 1 && id <= MAX_PLAYERS) {
        res.set('Cache-Control', 'no-store');
        res.sendFile(path.join(__dirname, 'public', 'player.html'));
    } else {
        res.status(404).send(`Invalid player ID. Must be between 1 and ${MAX_PLAYERS}.`);
    }
});

// Admin routing
app.get('/admin', (req, res) => {
    res.set('Cache-Control', 'no-store');
    res.sendFile(path.join(__dirname, 'public', 'admin.html'));
});

// LAN discovery + offline QR SVG endpoint
function detectLanIp(fallbackHost) {
    const interfaces = os.networkInterfaces();
    const candidates = [];

    for (const ifaces of Object.values(interfaces)) {
        if (!ifaces) continue;
        for (const info of ifaces) {
            if (info.family === 'IPv4' && !info.internal && info.address) {
                candidates.push(info.address);
            }
        }
    }

    const privatePreferred = candidates.find(ip =>
        ip.startsWith('192.168.') ||
        ip.startsWith('10.') ||
        /^172\.(1[6-9]|2\d|3[0-1])\./.test(ip)
    );
    if (privatePreferred) return privatePreferred;
    if (candidates.length > 0) return candidates[0];
    return fallbackHost || 'localhost';
}

function getNetworkInfoPayload(fallbackHost) {
    const addr = server.address();
    const actualPort = (addr && typeof addr === 'object' && addr.port) ? addr.port : PORT;
    const ip = detectLanIp(fallbackHost);
    const url = `http://${ip}:${actualPort}/join`;
    let qrSvg = '';
    try {
        // Omit fixed width/height so CSS viewBox scales cleanly in any container
        qrSvg = generateQrSvg(url);
    } catch (e) {
        console.error('QR generation failed:', e);
        qrSvg = '';
    }
    return { url, ip, port: actualPort, qrSvg };
}

app.get('/api/network-info', (req, res) => {
    res.set('Cache-Control', 'no-store');
    res.json(getNetworkInfoPayload(req.hostname));
});

app.get('/api/qr.svg', (req, res) => {
    const info = getNetworkInfoPayload(req.hostname);
    if (!info.qrSvg) {
        return res.status(500).send('QR code generation failed');
    }
    res.set('Content-Type', 'image/svg+xml');
    res.set('Cache-Control', 'no-store');
    res.send(info.qrSvg);
});

// Helper functions
function sanitizeName(raw, fallback) {
    if (typeof raw !== 'string') return fallback;
    const cleaned = raw.trim().replace(/\s+/g, ' ').slice(0, 24);
    return cleaned.length > 0 ? cleaned : fallback;
}

function getEligiblePlayerIds() {
    if (gameState.isTieBreaker && gameState.tieBreakerPlayers.length > 0) {
        return gameState.tieBreakerPlayers.filter(id => id >= 1 && id <= MAX_PLAYERS);
    }
    const ids = [];
    for (let i = 1; i <= gameState.numberOfPlayers; i++) ids.push(i);
    return ids;
}

function getAnsweredStats() {
    const eligible = getEligiblePlayerIds();
    let totalCount = 0;
    let answeredCount = 0;
    for (const id of eligible) {
        const p = gameState.players[id];
        if (p && p.connected) {
            totalCount++;
            if (p.currentAnswer !== null) answeredCount++;
        }
    }
    return { answeredCount, totalCount };
}

function getTiedLeaders() {
    const candidates = [];
    for (let i = 1; i <= gameState.numberOfPlayers; i++) {
        const p = gameState.players[i];
        if (p && (p.connected || p.score > 0)) {
            candidates.push({ id: i, score: p.score });
        }
    }
    if (candidates.length === 0) {
        for (let i = 1; i <= gameState.numberOfPlayers; i++) {
            const p = gameState.players[i];
            if (p) candidates.push({ id: i, score: p.score });
        }
    }
    if (candidates.length === 0) return [];
    const maxScore = Math.max(...candidates.map(c => c.score));
    return candidates.filter(c => c.score === maxScore).map(c => c.id);
}

function buildPublicState() {
    return {
        status: gameState.status,
        numberOfPlayers: gameState.numberOfPlayers,
        activePlayerTurn: gameState.activePlayerTurn,
        currentRound: gameState.currentRound,
        currentQuestionInRound: gameState.currentQuestionInRound,
        currentCategory: gameState.currentCategory,
        currentCategories: gameState.currentCategories,
        players: gameState.players,
        timerTimeLeft: gameState.timerTimeLeft,
        timerPaused: gameState.timerPaused,
        settings: gameState.settings,
        isTieBreaker: gameState.isTieBreaker,
        tieBreakerPlayers: gameState.tieBreakerPlayers,
        tieConfirmed: gameState.tieConfirmed,
        tiedLeaders: gameState.status === 'GAME_OVER' ? getTiedLeaders() : [],
        lastRoundStandings: gameState.lastRoundStandings,
        answeredStats: getAnsweredStats()
    };
}

function emitStateUpdate() {
    io.emit('state_update', buildPublicState());
}

function stopTimer() {
    if (gameState.timerIntervalId) {
        clearInterval(gameState.timerIntervalId);
        gameState.timerIntervalId = null;
    }
}

function getRandomCategories(num) {
    return db.getRandomCategories(num, gameState.usedCategories, gameState.activeCategories);
}

function shuffleQuestionRecord(q) {
    const options = [q.option0, q.option1, q.option2, q.option3];
    const correctText = options[0];

    for (let i = options.length - 1; i > 0; i--) {
        const j = Math.floor(Math.random() * (i + 1));
        [options[i], options[j]] = [options[j], options[i]];
    }

    const correctIndex = options.indexOf(correctText);
    return {
        id: q.id,
        text: q.question,
        options,
        correctIndex
    };
}

function buildActiveQuestionPayload(lockedAnswer = null) {
    // STRICT: Never include correctIndex or correctText in active question payload!
    return {
        text: gameState.currentQuestion.text,
        options: gameState.currentQuestion.options,
        duration: gameState.settings.questionDuration,
        timeLeft: gameState.timerTimeLeft,
        paused: gameState.timerPaused,
        category: gameState.currentCategory,
        isTieBreaker: gameState.isTieBreaker,
        tieBreakerPlayers: gameState.tieBreakerPlayers,
        lockedAnswer
    };
}

function resetAllCurrentAnswers() {
    for (let i = 1; i <= MAX_PLAYERS; i++) {
        gameState.players[i].currentAnswer = null;
    }
}

function clearQuestionState() {
    gameState.currentQuestion = { id: null, text: '', options: [], correctIndex: -1 };
    gameState.lastRevealPayload = null;
}

function snapshotRoundStandings(force = false) {
    const rows = [];
    let hasPositiveScore = false;
    for (let i = 1; i <= gameState.numberOfPlayers; i++) {
        const p = gameState.players[i];
        if (!p) continue;
        if (p.score > 0) hasPositiveScore = true;
        if (p.connected || p.score > 0) {
            rows.push({ id: i, name: p.name || `Spieler ${i}`, score: p.score || 0 });
        }
    }
    if (rows.length === 0) {
        for (let i = 1; i <= gameState.numberOfPlayers; i++) {
            const p = gameState.players[i];
            if (p) rows.push({ id: i, name: p.name || `Spieler ${i}`, score: p.score || 0 });
        }
    }
    rows.sort((a, b) => b.score - a.score || a.id - b.id);
    if (force || hasPositiveScore) {
        gameState.lastRoundStandings = rows;
    }
    return rows;
}

function recordGameWinnerIfResolved() {
    if (gameState.status !== 'GAME_OVER' || gameState.winRecorded) return [];
    const tiedLeaders = getTiedLeaders();
    if (tiedLeaders.length === 0) return [];
    const maxScore = Math.max(...tiedLeaders.map(id => (gameState.players[id] ? gameState.players[id].score : 0)));
    if (maxScore <= 0) return [];

    // Award win to sole leader OR to co-leaders once tie is explicitly confirmed
    if (tiedLeaders.length === 1 || (tiedLeaders.length > 1 && gameState.tieConfirmed)) {
        for (const id of tiedLeaders) {
            if (gameState.players[id]) {
                gameState.players[id].wins = (gameState.players[id].wins || 0) + 1;
            }
        }
        db.incrementPlayerWins(tiedLeaders);
        gameState.winRecorded = true;
        return tiedLeaders;
    }
    return [];
}

function performSoftReset() {
    // Snapshot current round standings before clearing scores (only if scores > 0)
    snapshotRoundStandings(false);

    stopTimer();
    gameState.timerPaused = false;
    gameState.timerTimeLeft = 0;
    gameState.isTieBreaker = false;
    gameState.tieBreakerPlayers = [];
    gameState.tieConfirmed = false;
    gameState.winRecorded = false;
    clearQuestionState();

    gameState.status = 'WAITING_FOR_PLAYERS';
    gameState.activePlayerTurn = 1;
    gameState.currentRound = 1;
    gameState.currentQuestionInRound = 0;
    gameState.currentCategory = null;
    gameState.usedCategories = [];
    gameState.currentCategories = [];

    // Reset current game score/answer, KEEP connected, socketId, name, wins, and totalPoints
    for (let i = 1; i <= MAX_PLAYERS; i++) {
        gameState.players[i].score = 0;
        gameState.players[i].currentAnswer = null;
    }

    db.softResetSession(gameState.numberOfPlayers);
    emitStateUpdate();
}

function performHardReset(adminSocketId) {
    stopTimer();
    gameState.timerPaused = false;
    gameState.timerTimeLeft = 0;
    gameState.isTieBreaker = false;
    gameState.tieBreakerPlayers = [];
    gameState.tieConfirmed = false;
    gameState.winRecorded = false;
    gameState.lastRoundStandings = [];
    clearQuestionState();

    gameState.status = 'WAITING_FOR_PLAYERS';
    gameState.activePlayerTurn = 1;
    gameState.currentRound = 1;
    gameState.currentQuestionInRound = 0;
    gameState.currentCategory = null;
    gameState.usedCategories = [];
    gameState.activeCategories = [];
    gameState.currentCategories = [];

    // Clear all player stats, names, and connections
    for (let i = 1; i <= MAX_PLAYERS; i++) {
        gameState.players[i].score = 0;
        gameState.players[i].totalPoints = 0;
        gameState.players[i].wins = 0;
        gameState.players[i].currentAnswer = null;
        gameState.players[i].name = `Spieler ${i}`;
        gameState.players[i].connected = false;
        gameState.players[i].socketId = null;
    }

    db.hardResetAll(gameState.numberOfPlayers);

    // Notify connected player clients to return to /join and clear localStorage
    io.emit('hard_reset');
    io.emit('game_reset');
    io.emit('names_updated', gameState.players);
    emitStateUpdate();
    sendAdminInventory(adminSocketId);
}

// Helper: Select and prep a question (NEVER emits question text/options/answer)
function prepQuestion(category, isTieBreaker = false) {
    const q = isTieBreaker
        ? db.getRandomQuestion(gameState.activeCategories)
        : db.getQuestion(category);

    if (!q) {
        return false;
    }

    gameState.currentQuestion = shuffleQuestionRecord(q);
    gameState.currentCategory = q.category || category;
    gameState.lastRevealPayload = null;
    gameState.timerPaused = false;
    gameState.status = 'QUESTION_READY';
    resetAllCurrentAnswers();

    if (!isTieBreaker) {
        gameState.currentQuestionInRound++;
    }

    io.emit('question_ready', {
        category: gameState.currentCategory,
        isTieBreaker: gameState.isTieBreaker,
        tieBreakerPlayers: gameState.tieBreakerPlayers
    });
    emitStateUpdate();
    return true;
}

function startCountdownInterval() {
    stopTimer();
    gameState.timerIntervalId = setInterval(() => {
        if (gameState.timerPaused) return;

        gameState.timerTimeLeft--;
        io.emit('timer_update', {
            timeLeft: gameState.timerTimeLeft,
            duration: gameState.settings.questionDuration,
            paused: gameState.timerPaused
        });

        if (gameState.timerTimeLeft <= 0) {
            stopTimer();
            handleShowResults();
        }
    }, 1000);
}

// Show Results State Transition
function handleShowResults() {
    gameState.status = 'SHOWING_RESULTS';
    gameState.timerPaused = false;

    const isDoubleFinal = !gameState.isTieBreaker &&
        gameState.settings.doubleFinalRound &&
        gameState.currentRound === gameState.settings.totalRounds;
    const pointsPerCorrect = isDoubleFinal ? 2 : 1;

    const eligibleIds = getEligiblePlayerIds();
    const playersScoreUpdates = [];
    const playerResults = {};

    for (let i = 1; i <= MAX_PLAYERS; i++) {
        const p = gameState.players[i];
        const isEligible = eligibleIds.includes(i);
        const selectedIndex = p.currentAnswer;
        const wasCorrect = isEligible && p.connected && selectedIndex === gameState.currentQuestion.correctIndex;
        const pointsEarned = wasCorrect ? pointsPerCorrect : 0;

        if (wasCorrect) {
            p.score += pointsEarned;
            p.totalPoints = (p.totalPoints || 0) + pointsEarned;
            playersScoreUpdates.push({ id: i, score: p.score, totalPoints: p.totalPoints });
        }

        if (i <= gameState.numberOfPlayers) {
            playerResults[i] = {
                selectedIndex,
                wasCorrect,
                pointsEarned
            };
        }
    }

    // Save progress explicitly to DB
    db.saveRoundEnd(playersScoreUpdates, gameState.currentQuestion.id, gameState);
    snapshotRoundStandings(false);

    const revealPayload = {
        scores: Object.fromEntries(Object.entries(gameState.players).map(([k, v]) => [k, v.score])),
        correctIndex: gameState.currentQuestion.correctIndex,
        correctText: gameState.currentQuestion.options[gameState.currentQuestion.correctIndex] || '',
        questionText: gameState.currentQuestion.text,
        options: gameState.currentQuestion.options,
        playerResults,
        pointsAwarded: pointsPerCorrect,
        isTieBreaker: gameState.isTieBreaker,
        tieBreakerPlayers: gameState.tieBreakerPlayers
    };
    gameState.lastRevealPayload = revealPayload;

    // Broadcast reveal to all clients (now that answering is over)
    io.emit('question_ended', revealPayload);

    // Send updated health and reveal details to admin
    if (gameState.admin.socketId) {
        io.to(gameState.admin.socketId).emit('inventory_health', db.getInventoryHealth());
        io.to(gameState.admin.socketId).emit('admin_show_results', revealPayload);
    }

    emitStateUpdate();
}

function sendAdminInventory(targetSocketId) {
    if (!targetSocketId) return;
    io.to(targetSocketId).emit('inventory_health', db.getInventoryHealth());
    io.to(targetSocketId).emit('all_categories', db.getAllCategories());
}

// WebSocket handlers
io.on('connection', (socket) => {
    console.log('A user connected:', socket.id);

    // Player Registration
    socket.on('register_player', (data) => {
        const playerId = parseInt(data && data.playerId, 10);
        if (playerId >= 1 && playerId <= MAX_PLAYERS) {
            // Update name only if explicitly provided and non-empty
            if (data && typeof data.name === 'string' && data.name.trim().length > 0) {
                const cleanName = sanitizeName(data.name, gameState.players[playerId].name);
                gameState.players[playerId].name = cleanName;
                db.updatePlayerName(playerId, cleanName);
                io.emit('names_updated', gameState.players);
            }

            gameState.players[playerId].connected = true;
            gameState.players[playerId].socketId = socket.id;
            socket.playerId = playerId;
            console.log(`Player ${playerId} (${gameState.players[playerId].name}) registered with socket ${socket.id}`);
            emitStateUpdate();

            // Reconnect recovery for every active phase
            if (gameState.status === 'WAITING_FOR_CATEGORY' && gameState.activePlayerTurn === playerId) {
                socket.emit('choose_category', gameState.currentCategories);
            } else if (gameState.status === 'QUESTION_ACTIVE') {
                socket.emit('show_question', buildActiveQuestionPayload(gameState.players[playerId].currentAnswer));
                socket.emit('timer_update', {
                    timeLeft: gameState.timerTimeLeft,
                    duration: gameState.settings.questionDuration,
                    paused: gameState.timerPaused
                });
            } else if (gameState.status === 'SHOWING_RESULTS' && gameState.lastRevealPayload) {
                socket.emit('show_question', buildActiveQuestionPayload(gameState.players[playerId].currentAnswer));
                socket.emit('question_ended', gameState.lastRevealPayload);
            }
        }
    });

    // Dedicated read-only TV Show Display Registration
    socket.on('register_display', () => {
        socket.isDisplay = true;
        gameState.displays.add(socket.id);
        socket.emit('state_update', buildPublicState());
        socket.emit('network_info', getNetworkInfoPayload());

        if (gameState.status === 'QUESTION_ACTIVE') {
            socket.emit('show_question', buildActiveQuestionPayload(null));
            socket.emit('timer_update', {
                timeLeft: gameState.timerTimeLeft,
                duration: gameState.settings.questionDuration,
                paused: gameState.timerPaused
            });
        } else if (gameState.status === 'SHOWING_RESULTS' && gameState.lastRevealPayload) {
            socket.emit('show_question', buildActiveQuestionPayload(null));
            socket.emit('question_ended', gameState.lastRevealPayload);
        }
    });

    // Admin Registration
    socket.on('register_admin', () => {
        gameState.admin.connected = true;
        gameState.admin.socketId = socket.id;
        socket.isAdmin = true;
        console.log(`Admin registered with socket ${socket.id}`);
        emitStateUpdate();
        sendAdminInventory(socket.id);

        // If admin refreshes during SHOWING_RESULTS, re-send the revealed answer text
        if (gameState.status === 'SHOWING_RESULTS' && gameState.lastRevealPayload) {
            io.to(socket.id).emit('admin_show_results', gameState.lastRevealPayload);
        }
    });

    // Game Flow Controls (Admin only)
    socket.on('start_new_game', (numPlayers) => {
        if (!socket.isAdmin) return;

        const parsedCount = parseInt(numPlayers, 10) || 4;
        gameState.numberOfPlayers = Math.min(MAX_PLAYERS, Math.max(2, parsedCount));

        stopTimer();
        gameState.timerPaused = false;
        gameState.timerTimeLeft = 0;
        gameState.isTieBreaker = false;
        gameState.tieBreakerPlayers = [];
        gameState.tieConfirmed = false;
        gameState.winRecorded = false;
        clearQuestionState();

        // Soft Reset game state
        gameState.status = 'WAITING_FOR_CATEGORY';
        gameState.activePlayerTurn = 1;
        gameState.currentRound = 1;
        gameState.currentQuestionInRound = 0;
        gameState.currentCategory = null;
        gameState.usedCategories = [];
        gameState.currentCategories = getRandomCategories(3);

        for (let i = 1; i <= MAX_PLAYERS; i++) {
            gameState.players[i].score = 0;
            gameState.players[i].currentAnswer = null;
        }

        db.startNewGame(gameState.numberOfPlayers);

        emitStateUpdate();

        const activeSocketId = gameState.players[gameState.activePlayerTurn].socketId;
        if (activeSocketId) {
            io.to(activeSocketId).emit('choose_category', gameState.currentCategories);
        }
    });

    socket.on('update_settings', (payload) => {
        if (!socket.isAdmin || !payload || typeof payload !== 'object') return;

        if (payload.totalRounds !== undefined) {
            const val = parseInt(payload.totalRounds, 10);
            if (!Number.isNaN(val)) {
                gameState.settings.totalRounds = Math.min(15, Math.max(1, val));
            }
        }
        if (payload.questionsPerRound !== undefined) {
            const val = parseInt(payload.questionsPerRound, 10);
            if (!Number.isNaN(val)) {
                gameState.settings.questionsPerRound = Math.min(10, Math.max(1, val));
            }
        }
        if (payload.questionDuration !== undefined) {
            const val = parseInt(payload.questionDuration, 10);
            if (!Number.isNaN(val)) {
                gameState.settings.questionDuration = Math.min(120, Math.max(5, val));
            }
        }
        if (typeof payload.doubleFinalRound === 'boolean') {
            gameState.settings.doubleFinalRound = payload.doubleFinalRound;
        }
        if (typeof payload.theme === 'string' && /^[a-z0-9-]+$/i.test(payload.theme.trim())) {
            gameState.settings.theme = payload.theme.trim().toLowerCase();
            gameState.settings.christmasTheme = gameState.settings.theme === 'christmas';
        } else if (typeof payload.christmasTheme === 'boolean') {
            gameState.settings.christmasTheme = payload.christmasTheme;
            gameState.settings.theme = payload.christmasTheme ? 'christmas' : 'normal';
        }

        db.saveSettings(gameState.settings);
        emitStateUpdate();
    });

    socket.on('update_player_count', (payload) => {
        if (!socket.isAdmin) return;
        const parsedCount = parseInt(payload && payload.count, 10) || 4;
        gameState.numberOfPlayers = Math.min(MAX_PLAYERS, Math.max(2, parsedCount));
        emitStateUpdate();
    });

    socket.on('update_active_categories', (categoriesArray) => {
        if (!socket.isAdmin) return;
        if (Array.isArray(categoriesArray)) {
            gameState.activeCategories = categoriesArray;
            db.saveActiveCategories(gameState.activeCategories);
            emitStateUpdate();
        }
    });

    socket.on('update_player_names', (namesDict) => {
        if (!socket.isAdmin || !namesDict || typeof namesDict !== 'object') return;
        for (const [idStr, rawName] of Object.entries(namesDict)) {
            const id = parseInt(idStr, 10);
            if (gameState.players[id]) {
                const cleanName = sanitizeName(rawName, `Spieler ${id}`);
                gameState.players[id].name = cleanName;
                db.updatePlayerName(id, cleanName);
            }
        }
        io.emit('names_updated', gameState.players);
        emitStateUpdate();
    });

    socket.on('manual_score_adjust', (payload) => {
        if (!socket.isAdmin) return;
        const playerId = parseInt(payload && payload.playerId, 10);
        const delta = parseInt(payload && payload.delta !== undefined ? payload.delta : payload && payload.amount, 10);

        if (gameState.players[playerId] && !Number.isNaN(delta)) {
            const oldScore = gameState.players[playerId].score;
            let newScore = oldScore + delta;
            if (newScore < 0) newScore = 0;
            const actualDelta = newScore - oldScore;

            gameState.players[playerId].score = newScore;
            gameState.players[playerId].totalPoints = Math.max(0, (gameState.players[playerId].totalPoints || 0) + actualDelta);
            db.updatePlayerScore(playerId, newScore);
            db.updatePlayerTotalPoints(playerId, gameState.players[playerId].totalPoints);
            snapshotRoundStandings(false);
            io.emit('score_update', gameState.players);
            emitStateUpdate();
        }
    });

    socket.on('soft_reset', () => {
        if (!socket.isAdmin) return;
        performSoftReset();
    });

    socket.on('hard_reset', () => {
        if (!socket.isAdmin) return;
        performHardReset(socket.id);
    });

    socket.on('reset_db_questions', () => {
        if (!socket.isAdmin) return;
        performHardReset(socket.id);
    });

    socket.on('reset_progress', (numPlayers) => {
        if (!socket.isAdmin) return;

        const parsedCount = parseInt(numPlayers, 10) || 4;
        gameState.numberOfPlayers = Math.min(MAX_PLAYERS, Math.max(2, parsedCount));

        stopTimer();
        gameState.timerPaused = false;
        gameState.timerTimeLeft = 0;
        gameState.isTieBreaker = false;
        gameState.tieBreakerPlayers = [];
        gameState.tieConfirmed = false;
        gameState.winRecorded = false;
        clearQuestionState();

        gameState.status = 'WAITING_FOR_CATEGORY';
        gameState.activePlayerTurn = 1;
        gameState.currentRound = 1;
        gameState.currentQuestionInRound = 0;
        gameState.currentCategory = null;
        gameState.usedCategories = [];
        gameState.currentCategories = getRandomCategories(3);

        for (let i = 1; i <= MAX_PLAYERS; i++) {
            gameState.players[i].score = 0;
            gameState.players[i].currentAnswer = null;
        }

        db.resetProgress(gameState.numberOfPlayers);

        emitStateUpdate();

        const activeSocketId = gameState.players[gameState.activePlayerTurn].socketId;
        if (activeSocketId) {
            io.to(activeSocketId).emit('choose_category', gameState.currentCategories);
        }
    });

    // Category Selection (Active Player, or Admin acting as rescue control)
    socket.on('select_category', (category) => {
        const isAllowed = socket.isAdmin || socket.playerId === gameState.activePlayerTurn;
        if (!isAllowed || gameState.status !== 'WAITING_FOR_CATEGORY') return;

        const cleanCategory = typeof category === 'string' ? category.trim() : '';
        if (!cleanCategory) {
            if (gameState.admin.socketId) {
                io.to(gameState.admin.socketId).emit('admin_error', {
                    message: 'Ungültige Kategorie ausgewählt.'
                });
            }
            return;
        }

        const prevCategory = gameState.currentCategory;
        const ok = prepQuestion(cleanCategory, false);
        if (!ok) {
            gameState.currentCategory = prevCategory;
            if (gameState.admin.socketId) {
                io.to(gameState.admin.socketId).emit('admin_error', {
                    message: `Keine ungespielten Fragen in der Kategorie „${cleanCategory}“ verfügbar.`
                });
            }
            return;
        }

        gameState.currentCategory = cleanCategory;
        if (!gameState.usedCategories.includes(cleanCategory)) {
            gameState.usedCategories.push(cleanCategory);
        }
    });

    // Start Question (Admin)
    socket.on('start_question', () => {
        if (!socket.isAdmin || gameState.status !== 'QUESTION_READY') return;

        gameState.status = 'QUESTION_ACTIVE';
        gameState.timerTimeLeft = gameState.settings.questionDuration;
        gameState.timerPaused = false;
        resetAllCurrentAnswers();

        // STRICT: NEVER send correctIndex or correctText!
        io.emit('show_question', buildActiveQuestionPayload(null));
        emitStateUpdate();

        startCountdownInterval();
    });

    // Host Rescue Controls (Admin only — intentionally NO "Reveal Now" event!)
    socket.on('toggle_pause_timer', () => {
        if (!socket.isAdmin || gameState.status !== 'QUESTION_ACTIVE') return;

        gameState.timerPaused = !gameState.timerPaused;
        io.emit('timer_update', {
            timeLeft: gameState.timerTimeLeft,
            duration: gameState.settings.questionDuration,
            paused: gameState.timerPaused
        });
        emitStateUpdate();
    });

    socket.on('extend_timer', () => {
        if (!socket.isAdmin || gameState.status !== 'QUESTION_ACTIVE') return;

        gameState.timerTimeLeft += 10;
        io.emit('timer_update', {
            timeLeft: gameState.timerTimeLeft,
            duration: gameState.settings.questionDuration,
            paused: gameState.timerPaused
        });
        emitStateUpdate();
    });

    socket.on('skip_question', () => {
        if (!socket.isAdmin) return;
        if (gameState.status !== 'QUESTION_READY' && gameState.status !== 'QUESTION_ACTIVE') return;

        stopTimer();
        gameState.timerPaused = false;
        gameState.timerTimeLeft = 0;
        resetAllCurrentAnswers();

        // Mark skipped question as asked so it doesn't reappear right away
        if (gameState.currentQuestion.id) {
            db.markQuestionAsked(gameState.currentQuestion.id);
        }

        let nextQ = gameState.isTieBreaker
            ? db.getRandomQuestion(gameState.activeCategories)
            : db.getQuestion(gameState.currentCategory);

        // Fallback: if the current category is exhausted, pull from any other active category
        if (!nextQ && !gameState.isTieBreaker) {
            nextQ = db.getRandomQuestion(gameState.activeCategories);
            if (nextQ) {
                io.to(socket.id).emit('admin_error', {
                    message: `Kategorie „${gameState.currentCategory}“ leer – Ersatzfrage aus „${nextQ.category}“ geladen.`
                });
            }
        }

        if (!nextQ) {
            // No unplayed questions left anywhere: return safely to WAITING_FOR_CATEGORY instead of freezing
            clearQuestionState();
            gameState.status = 'WAITING_FOR_CATEGORY';
            gameState.currentQuestionInRound = Math.max(0, gameState.currentQuestionInRound - 1);
            gameState.currentCategories = getRandomCategories(3);
            io.to(socket.id).emit('admin_error', {
                message: 'Keine weiteren ungespielten Fragen verfügbar. Bitte Kategorie wechseln, Fragen zurücksetzen oder eine eigene Frage hinzufügen.'
            });
            sendAdminInventory(socket.id);
            emitStateUpdate();
            const activeSocketId = gameState.players[gameState.activePlayerTurn].socketId;
            if (activeSocketId) {
                io.to(activeSocketId).emit('choose_category', gameState.currentCategories);
            }
            return;
        }

        gameState.currentQuestion = shuffleQuestionRecord(nextQ);
        gameState.currentCategory = nextQ.category || gameState.currentCategory;
        gameState.lastRevealPayload = null;
        gameState.status = 'QUESTION_READY';

        io.emit('question_ready', {
            category: gameState.currentCategory,
            isTieBreaker: gameState.isTieBreaker,
            tieBreakerPlayers: gameState.tieBreakerPlayers
        });
        sendAdminInventory(socket.id);
        emitStateUpdate();
    });

    // Skip active player's turn during WAITING_FOR_CATEGORY (Admin rescue control)
    socket.on('skip_turn', () => {
        if (!socket.isAdmin || gameState.status !== 'WAITING_FOR_CATEGORY') return;

        gameState.activePlayerTurn = (gameState.activePlayerTurn % gameState.numberOfPlayers) + 1;
        emitStateUpdate();

        const activeSocketId = gameState.players[gameState.activePlayerTurn].socketId;
        if (activeSocketId) {
            io.to(activeSocketId).emit('choose_category', gameState.currentCategories);
        }
    });

    // Submit Answer (Player)
    socket.on('submit_answer', (answerIndex) => {
        if (gameState.status !== 'QUESTION_ACTIVE' || !socket.playerId) return;

        const pId = socket.playerId;
        const parsedIndex = parseInt(answerIndex, 10);
        if (Number.isNaN(parsedIndex) || parsedIndex < 0 || parsedIndex > 3) return;

        // During a tie-breaker, only tied players may answer
        if (gameState.isTieBreaker && !gameState.tieBreakerPlayers.includes(pId)) return;

        // Only accept first answer
        if (gameState.players[pId].currentAnswer === null) {
            gameState.players[pId].currentAnswer = parsedIndex;
            emitStateUpdate();

            // Check if all eligible connected players have answered
            const eligibleIds = getEligiblePlayerIds();
            let allAnswered = true;
            for (const id of eligibleIds) {
                if (gameState.players[id] && gameState.players[id].connected && gameState.players[id].currentAnswer === null) {
                    allAnswered = false;
                    break;
                }
            }

            if (allAnswered) {
                stopTimer();
                handleShowResults();
            }
        }
    });

    // Next State / Next Player Turn (Admin)
    socket.on('next_state', () => {
        if (!socket.isAdmin || gameState.status !== 'SHOWING_RESULTS') return;

        if (gameState.isTieBreaker) {
            gameState.isTieBreaker = false;
            gameState.tieBreakerPlayers = [];
            gameState.tieConfirmed = false;
            gameState.status = 'GAME_OVER';
            clearQuestionState();
            recordGameWinnerIfResolved();
            emitStateUpdate();
            return;
        }

        if (gameState.currentQuestionInRound < gameState.settings.questionsPerRound) {
            const ok = prepQuestion(gameState.currentCategory, false);
            if (!ok) {
                io.to(socket.id).emit('admin_error', {
                    message: 'Keine weiteren Fragen in dieser Kategorie verfügbar. Nächste Runde wird gestartet.'
                });
                if (gameState.currentRound >= gameState.settings.totalRounds) {
                    gameState.status = 'GAME_OVER';
                    gameState.tieConfirmed = false;
                    recordGameWinnerIfResolved();
                    emitStateUpdate();
                } else {
                    gameState.currentRound++;
                    gameState.currentQuestionInRound = 0;
                    gameState.currentCategory = null;
                    gameState.activePlayerTurn = (gameState.activePlayerTurn % gameState.numberOfPlayers) + 1;
                    gameState.status = 'WAITING_FOR_CATEGORY';
                    gameState.currentCategories = getRandomCategories(3);
                    emitStateUpdate();
                    const activeSocketId = gameState.players[gameState.activePlayerTurn].socketId;
                    if (activeSocketId) {
                        io.to(activeSocketId).emit('choose_category', gameState.currentCategories);
                    }
                }
            }
        } else if (gameState.currentRound >= gameState.settings.totalRounds) {
            gameState.status = 'GAME_OVER';
            gameState.tieConfirmed = false;
            clearQuestionState();
            recordGameWinnerIfResolved();
            emitStateUpdate();
        } else {
            gameState.currentRound++;
            gameState.currentQuestionInRound = 0;
            gameState.currentCategory = null;
            gameState.activePlayerTurn = (gameState.activePlayerTurn % gameState.numberOfPlayers) + 1;
            gameState.status = 'WAITING_FOR_CATEGORY';
            gameState.currentCategories = getRandomCategories(3);
            clearQuestionState();

            emitStateUpdate();

            const activeSocketId = gameState.players[gameState.activePlayerTurn].socketId;
            if (activeSocketId) {
                io.to(activeSocketId).emit('choose_category', gameState.currentCategories);
            }
        }
    });

    // Tie-Breaker ("Stechen") Controls (Admin only)
    socket.on('start_tiebreaker', () => {
        if (!socket.isAdmin || gameState.status !== 'GAME_OVER') return;

        const tied = getTiedLeaders();
        if (tied.length < 2) return;

        const q = db.getRandomQuestion(gameState.activeCategories);
        if (!q) {
            io.to(socket.id).emit('admin_error', {
                message: 'Keine ungespielten Fragen für ein Stechen verfügbar. Bitte zuerst Fragen in der DB zurücksetzen oder eine eigene Frage hinzufügen.'
            });
            return;
        }

        stopTimer();
        gameState.isTieBreaker = true;
        gameState.tieBreakerPlayers = tied;
        gameState.tieConfirmed = false;
        gameState.timerPaused = false;
        gameState.currentQuestion = shuffleQuestionRecord(q);
        gameState.currentCategory = q.category;
        gameState.lastRevealPayload = null;
        gameState.status = 'QUESTION_READY';
        resetAllCurrentAnswers();

        io.emit('question_ready', {
            category: gameState.currentCategory,
            isTieBreaker: true,
            tieBreakerPlayers: gameState.tieBreakerPlayers
        });
        emitStateUpdate();
    });

    socket.on('confirm_tie', () => {
        if (!socket.isAdmin || gameState.status !== 'GAME_OVER') return;
        gameState.tieConfirmed = true;
        recordGameWinnerIfResolved();
        emitStateUpdate();
    });

    socket.on('restart_round', () => {
        if (!socket.isAdmin || gameState.status === 'GAME_OVER' || gameState.status === 'WAITING_FOR_PLAYERS') return;

        stopTimer();
        gameState.timerPaused = false;
        gameState.timerTimeLeft = 0;
        gameState.isTieBreaker = false;
        gameState.tieBreakerPlayers = [];
        gameState.currentQuestionInRound = 0;
        gameState.currentCategory = null;
        gameState.status = 'WAITING_FOR_CATEGORY';
        clearQuestionState();
        resetAllCurrentAnswers();

        gameState.currentCategories = getRandomCategories(3);
        emitStateUpdate();

        const activeSocketId = gameState.players[gameState.activePlayerTurn].socketId;
        if (activeSocketId) {
            io.to(activeSocketId).emit('choose_category', gameState.currentCategories);
        }
    });

    socket.on('end_game', () => {
        if (!socket.isAdmin || gameState.status === 'WAITING_FOR_PLAYERS') return;

        stopTimer();
        gameState.timerPaused = false;
        gameState.isTieBreaker = false;
        gameState.tieBreakerPlayers = [];
        gameState.tieConfirmed = false;
        gameState.status = 'GAME_OVER';
        clearQuestionState();
        recordGameWinnerIfResolved();
        emitStateUpdate();
    });

    // Custom Family Questions & CSV Reload (Admin only)
    socket.on('add_custom_question', (payload) => {
        if (!socket.isAdmin) return;
        const result = db.addCustomQuestion(payload || {});
        if (result.error) {
            io.to(socket.id).emit('custom_question_result', { ok: false, message: result.error });
            return;
        }
        if (result.inserted) {
            io.to(socket.id).emit('custom_question_result', { ok: true, message: 'Eigene Frage erfolgreich gespeichert!' });
        } else {
            io.to(socket.id).emit('custom_question_result', { ok: false, message: 'Diese Frage existiert in dieser Kategorie bereits.' });
        }
        sendAdminInventory(socket.id);
    });

    socket.on('reload_csv', () => {
        if (!socket.isAdmin) return;
        db.loadCSV(() => {
            io.to(socket.id).emit('csv_reloaded', { ok: true, message: 'questions.csv neu eingelesen.' });
            sendAdminInventory(socket.id);
        });
    });

    socket.on('disconnect', () => {
        console.log('A user disconnected:', socket.id);
        if (socket.isDisplay) {
            gameState.displays.delete(socket.id);
        }
        if (socket.playerId) {
            const pId = socket.playerId;
            // Guard against disconnect race when player reloads/reconnects quickly
            if (gameState.players[pId].socketId === socket.id) {
                const wasUnansweredEligible =
                    gameState.status === 'QUESTION_ACTIVE' &&
                    getEligiblePlayerIds().includes(pId) &&
                    gameState.players[pId].currentAnswer === null;

                gameState.players[pId].connected = false;
                gameState.players[pId].socketId = null;

                if (wasUnansweredEligible && !gameState.timerPaused) {
                    gameState.timerPaused = true;
                    io.emit('timer_update', {
                        timeLeft: gameState.timerTimeLeft,
                        duration: gameState.settings.questionDuration,
                        paused: gameState.timerPaused
                    });
                    if (gameState.admin.socketId) {
                        const playerName = gameState.players[pId].name || `Spieler ${pId}`;
                        io.to(gameState.admin.socketId).emit('admin_error', {
                            message: `${playerName} hat die Verbindung getrennt — Timer wurde automatisch pausiert.`
                        });
                    }
                }

                emitStateUpdate();
            }
        } else if (socket.isAdmin) {
            if (gameState.admin.socketId === socket.id) {
                gameState.admin.connected = false;
                gameState.admin.socketId = null;
                emitStateUpdate();
            }
        }
    });
});

// Load CSV and start server
function initializeGame() {
    return new Promise((resolve) => {
        db.initDB();
        db.initPlayers();

        db.loadCSV(() => {
            const recoveryData = db.loadRecoveryData();
            if (recoveryData && recoveryData.meta) {
                const m = recoveryData.meta;
                if (m.settings_json) {
                    try {
                        const parsed = JSON.parse(m.settings_json);
                        if (parsed && typeof parsed === 'object') {
                            if (typeof parsed.totalRounds === 'number') gameState.settings.totalRounds = Math.min(15, Math.max(1, parsed.totalRounds));
                            if (typeof parsed.questionsPerRound === 'number') gameState.settings.questionsPerRound = Math.min(10, Math.max(1, parsed.questionsPerRound));
                            if (typeof parsed.questionDuration === 'number') gameState.settings.questionDuration = Math.min(120, Math.max(5, parsed.questionDuration));
                            if (typeof parsed.doubleFinalRound === 'boolean') gameState.settings.doubleFinalRound = parsed.doubleFinalRound;
                            if (typeof parsed.theme === 'string' && /^[a-z0-9-]+$/i.test(parsed.theme.trim())) {
                                gameState.settings.theme = parsed.theme.trim().toLowerCase();
                                gameState.settings.christmasTheme = gameState.settings.theme === 'christmas';
                            } else if (typeof parsed.christmasTheme === 'boolean') {
                                gameState.settings.christmasTheme = parsed.christmasTheme;
                                gameState.settings.theme = parsed.christmasTheme ? 'christmas' : 'normal';
                            }
                        }
                    } catch (e) {
                        console.warn('Could not parse persisted settings_json:', e.message);
                    }
                }
                if (m.active_categories) {
                    try {
                        const parsedCats = JSON.parse(m.active_categories);
                        if (Array.isArray(parsedCats)) {
                            gameState.activeCategories = parsedCats;
                        }
                    } catch (e) {
                        console.warn('Could not parse persisted active_categories:', e.message);
                    }
                }
                if (m.status !== 'WAITING_FOR_PLAYERS' && m.status !== 'GAME_OVER') {
                    gameState.status = m.status;
                    gameState.currentRound = m.current_round || 1;
                    gameState.activePlayerTurn = m.active_player_turn || 1;
                    gameState.currentCategory = m.current_category;
                    gameState.usedCategories = JSON.parse(m.used_categories || '[]');
                    gameState.currentQuestionInRound = m.current_question_in_round || 0;
                    gameState.numberOfPlayers = Math.min(MAX_PLAYERS, Math.max(2, m.number_of_players || 4));
                    console.log('Crash recovery successful. Resumed from Round', gameState.currentRound);

                    if (gameState.status === 'WAITING_FOR_CATEGORY') {
                        gameState.currentCategories = getRandomCategories(3);
                    } else {
                        gameState.status = 'WAITING_FOR_CATEGORY';
                        gameState.currentQuestionInRound = Math.max(0, gameState.currentQuestionInRound - 1);
                        gameState.currentCategories = getRandomCategories(3);
                    }
                } else {
                    gameState.status = 'WAITING_FOR_PLAYERS';
                    db.startNewGame(gameState.numberOfPlayers);
                }
            }

            if (recoveryData && recoveryData.players) {
                recoveryData.players.forEach(pData => {
                    if (pData.id >= 1 && pData.id <= MAX_PLAYERS) {
                        gameState.players[pData.id].score = pData.score || 0;
                        gameState.players[pData.id].totalPoints = pData.total_points || 0;
                        gameState.players[pData.id].wins = pData.wins || 0;
                        if (pData.name && pData.name.trim().length > 0) {
                            gameState.players[pData.id].name = pData.name;
                        }
                    }
                });
            }

            server.listen(PORT, () => {
                console.log(`Quiz server listening at http://localhost:${PORT}`);
                console.log(`  TV Show Display : http://localhost:${PORT}/tv`);
                console.log(`  Admin Dashboard : http://localhost:${PORT}/admin`);
                console.log(`  Player Join     : http://localhost:${PORT}/join`);
                resolve();
            });
        });
    });
}

if (require.main === module) {
    initializeGame();
}

module.exports = { app, server, io, initializeGame, gameState };
