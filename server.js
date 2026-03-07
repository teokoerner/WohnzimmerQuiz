const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const path = require('path');
const db = require('./db.js');

const app = express();
const server = http.createServer(app);
const io = new Server(server);

const PORT = process.env.PORT || 3000;

// Global game state
const gameState = {
    status: 'WAITING_FOR_PLAYERS',
    numberOfPlayers: 4,
    activePlayerTurn: 1,
    currentQuestionInRound: 0,
    currentCategory: null,
    usedCategories: [],
    activeCategories: [],
    currentCategories: [],
    players: {
        1: { connected: false, score: 0, socketId: null, currentAnswer: null, name: 'Spieler 1' },
        2: { connected: false, score: 0, socketId: null, currentAnswer: null, name: 'Spieler 2' },
        3: { connected: false, score: 0, socketId: null, currentAnswer: null, name: 'Spieler 3' },
        4: { connected: false, score: 0, socketId: null, currentAnswer: null, name: 'Spieler 4' }
    },
    admin: { connected: false, socketId: null },
    currentQuestion: { id: null, text: '', options: [], correctIndex: -1 },
    timerTimeLeft: 0,
    timerIntervalId: null
};

// Serve static assets from 'public' directory
app.use(express.static(path.join(__dirname, 'public')));

// Client routing
app.get('/player/:id', (req, res) => {
    const id = parseInt(req.params.id, 10);
    // Explicitly check for players 1 through 4
    if (id >= 1 && id <= 4) {
        res.sendFile(path.join(__dirname, 'public', 'player.html'));
    } else {
        res.status(404).send('Invalid player ID. Must be between 1 and 4.');
    }
});

// Admin routing
app.get('/admin', (req, res) => {
    res.sendFile(path.join(__dirname, 'public', 'admin.html'));
});

// Helper functions
function emitStateUpdate() {
    io.emit('state_update', {
        status: gameState.status,
        numberOfPlayers: gameState.numberOfPlayers,
        activePlayerTurn: gameState.activePlayerTurn,
        currentRound: gameState.currentRound,
        currentQuestionInRound: gameState.currentQuestionInRound,
        currentCategory: gameState.currentCategory,
        currentCategories: gameState.currentCategories,
        players: gameState.players,
        timerTimeLeft: gameState.timerTimeLeft
    });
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

// Helper: Select and prep a question
function prepQuestion(category) {
    const q = db.getQuestion(category);
    if (q) {
        let options = [q.option0, q.option1, q.option2, q.option3];
        let correctText = options[0]; // Based on the new CSV structure, Option0 is always the right answer

        // Shuffle options
        for (let i = options.length - 1; i > 0; i--) {
            const j = Math.floor(Math.random() * (i + 1));
            [options[i], options[j]] = [options[j], options[i]];
        }

        let newCorrectIndex = options.indexOf(correctText);

        gameState.currentQuestion = {
            id: q.id,
            text: q.question,
            options: options,
            correctIndex: newCorrectIndex
        };
        gameState.status = 'QUESTION_READY';
        gameState.currentQuestionInRound++;
        io.emit('question_ready', { category: category });
        emitStateUpdate();
    }
}

// WebSocket basic connection logging
io.on('connection', (socket) => {
    console.log('A user connected:', socket.id);

    // Player Registration
    socket.on('register_player', (data) => {
        const playerId = parseInt(data.playerId, 10);
        if (playerId >= 1 && playerId <= 4) {
            gameState.players[playerId].connected = true;
            gameState.players[playerId].socketId = socket.id;
            socket.playerId = playerId; // Attach to socket for disconnect
            console.log(`Player ${playerId} registered with socket ${socket.id}`);
            emitStateUpdate();

            // Handle reconnect logic if they missed a category selection event
            if (gameState.status === 'WAITING_FOR_CATEGORY' && gameState.activePlayerTurn === playerId) {
                socket.emit('choose_category', gameState.currentCategories);
            }
        }
    });

    // Admin Registration
    socket.on('register_admin', () => {
        gameState.admin.connected = true;
        gameState.admin.socketId = socket.id;
        socket.isAdmin = true;
        console.log(`Admin registered with socket ${socket.id}`);
        emitStateUpdate();
        io.to(socket.id).emit('inventory_health', db.getInventoryHealth());
        io.to(socket.id).emit('all_categories', db.getAllCategories());
    });

    // Game Flow Controls (Admin/System)
    socket.on('start_new_game', (numPlayers) => {
        if (!socket.isAdmin) return;

        gameState.numberOfPlayers = parseInt(numPlayers, 10) || 4;

        // Soft Reset game state
        gameState.status = 'WAITING_FOR_CATEGORY';
        gameState.activePlayerTurn = 1;
        gameState.currentRound = 1;
        gameState.currentQuestionInRound = 0;
        gameState.currentCategory = null;
        gameState.usedCategories = [];
        gameState.currentCategories = getRandomCategories(3);

        for (let i = 1; i <= gameState.numberOfPlayers; i++) {
            gameState.players[i].score = 0;
            gameState.players[i].currentAnswer = null;
        }

        db.startNewGame(gameState.numberOfPlayers);

        // Notify all of state change
        emitStateUpdate();

        // Send categories only to active player
        const activeSocketId = gameState.players[gameState.activePlayerTurn].socketId;
        if (activeSocketId) {
            io.to(activeSocketId).emit('choose_category', gameState.currentCategories);
        }
    });

    socket.on('update_player_count', (payload) => {
        if (!socket.isAdmin) return;
        gameState.numberOfPlayers = parseInt(payload.count, 10) || 4;
        emitStateUpdate();
    });

    socket.on('update_active_categories', (categoriesArray) => {
        if (!socket.isAdmin) return;
        gameState.activeCategories = categoriesArray;
        emitStateUpdate();
    });

    socket.on('update_player_names', (namesDict) => {
        if (!socket.isAdmin) return;
        for (const [id, name] of Object.entries(namesDict)) {
            if (gameState.players[id]) {
                gameState.players[id].name = name;
            }
        }
        io.emit('names_updated', gameState.players);
        emitStateUpdate();
    });

    socket.on('manual_score_adjust', (payload) => {
        if (!socket.isAdmin) return;
        const playerId = parseInt(payload.playerId, 10);
        const delta = parseInt(payload.delta !== undefined ? payload.delta : payload.amount, 10);

        if (gameState.players[playerId]) {
            let newScore = gameState.players[playerId].score + delta;
            if (newScore < 0) newScore = 0;

            gameState.players[playerId].score = newScore;
            db.updatePlayerScore(playerId, newScore);
            io.emit('score_update', gameState.players);
            emitStateUpdate();
        }
    });

    socket.on('reset_db_questions', () => {
        if (!socket.isAdmin) return;

        // Hard Reset game state memory
        gameState.status = 'WAITING_FOR_PLAYERS';
        gameState.activePlayerTurn = 1;
        gameState.currentRound = 1;
        gameState.currentQuestionInRound = 0;
        gameState.currentCategory = null;
        gameState.usedCategories = [];
        gameState.currentCategories = [];

        for (let i = 1; i <= 4; i++) {
            gameState.players[i].score = 0;
            gameState.players[i].currentAnswer = null;
        }

        db.resetProgress(gameState.numberOfPlayers);

        // Broadcast reset to all
        io.emit('game_reset');
        emitStateUpdate();
        io.to(socket.id).emit('inventory_health', db.getInventoryHealth());
    });

    socket.on('reset_progress', (numPlayers) => {
        if (!socket.isAdmin) return;

        gameState.numberOfPlayers = parseInt(numPlayers, 10) || 4;

        // Hard Reset game state
        gameState.status = 'WAITING_FOR_CATEGORY';
        gameState.activePlayerTurn = 1;
        gameState.currentRound = 1;
        gameState.currentQuestionInRound = 0;
        gameState.currentCategory = null;
        gameState.usedCategories = [];
        gameState.currentCategories = getRandomCategories(3);

        for (let i = 1; i <= gameState.numberOfPlayers; i++) {
            gameState.players[i].score = 0;
            gameState.players[i].currentAnswer = null;
        }

        db.resetProgress(gameState.numberOfPlayers);

        // Notify all of state change
        emitStateUpdate();

        // Send categories only to active player
        const activeSocketId = gameState.players[gameState.activePlayerTurn].socketId;
        if (activeSocketId) {
            io.to(activeSocketId).emit('choose_category', gameState.currentCategories);
        }
    });


    // Category Selection (Active Player)
    socket.on('select_category', (category) => {
        if (socket.playerId !== gameState.activePlayerTurn || gameState.status !== 'WAITING_FOR_CATEGORY') return;

        gameState.currentCategory = category;
        gameState.usedCategories.push(category);
        prepQuestion(category);
    });

    // Start Question (Admin)
    socket.on('start_question', () => {
        if (!socket.isAdmin || gameState.status !== 'QUESTION_READY') return;

        gameState.status = 'QUESTION_ACTIVE';
        gameState.timerTimeLeft = 20;

        // Reset player answers
        for (let i = 1; i <= gameState.numberOfPlayers; i++) {
            gameState.players[i].currentAnswer = null;
        }

        io.emit('show_question', {
            text: gameState.currentQuestion.text,
            options: gameState.currentQuestion.options
        });
        emitStateUpdate();

        // Start Server Timer
        stopTimer();
        gameState.timerIntervalId = setInterval(() => {
            gameState.timerTimeLeft--;
            io.emit('timer_update', { timeLeft: gameState.timerTimeLeft });

            if (gameState.timerTimeLeft <= 0) {
                stopTimer();
                handleShowResults();
            }
        }, 1000);
    });

    // Submit Answer (Player)
    socket.on('submit_answer', (answerIndex) => {
        if (gameState.status !== 'QUESTION_ACTIVE' || !socket.playerId) return;

        const pId = socket.playerId;
        // Only accept first answer
        if (gameState.players[pId].currentAnswer === null) {
            gameState.players[pId].currentAnswer = answerIndex;

            emitStateUpdate(); // Update admin dashboard that someone answered

            // Check if all connected players have answered
            let allAnswered = true;
            for (let i = 1; i <= gameState.numberOfPlayers; i++) {
                if (gameState.players[i].connected && gameState.players[i].currentAnswer === null) {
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

    // Show Results State Transition
    function handleShowResults() {
        gameState.status = 'SHOWING_RESULTS';

        const playersScoreUpdates = [];
        // Calculate scores
        for (let i = 1; i <= gameState.numberOfPlayers; i++) {
            const p = gameState.players[i];
            if (p.connected && p.currentAnswer === gameState.currentQuestion.correctIndex) {
                p.score += 1; // e.g., 1 point per correct answer
                playersScoreUpdates.push({ id: i, score: p.score });
            }
        }

        // Save progress explicitly to DB
        db.saveRoundEnd(playersScoreUpdates, gameState.currentQuestion.id, gameState);

        // Send question_ended to all, including correctIndex for player feedback
        io.emit('question_ended', {
            scores: Object.fromEntries(Object.entries(gameState.players).map(([k, v]) => [k, v.score])),
            correctIndex: gameState.currentQuestion.correctIndex
        });

        // Send updated health to admin
        if (gameState.admin.socketId) {
            io.to(gameState.admin.socketId).emit('inventory_health', db.getInventoryHealth());
        }

        // Send the actual correct index only to the admin
        if (gameState.admin.socketId) {
            io.to(gameState.admin.socketId).emit('admin_show_results', {
                correctIndex: gameState.currentQuestion.correctIndex
            });
        }

        emitStateUpdate();
    }

    // Next State / Next Player Turn (Admin)
    socket.on('next_state', () => {
        if (!socket.isAdmin || gameState.status !== 'SHOWING_RESULTS') return;

        if (gameState.currentQuestionInRound < 3) {
            // Still in the same round, prep another question from the same category
            prepQuestion(gameState.currentCategory);
        } else {
            // End of round.
            if (gameState.currentRound >= 5) {
                // End of game
                gameState.status = 'GAME_OVER';
                emitStateUpdate();
            } else {
                // Next round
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
    });

    socket.on('restart_round', () => {
        if (!socket.isAdmin || gameState.status === 'GAME_OVER' || gameState.status === 'WAITING_FOR_PLAYERS') return;

        gameState.currentQuestionInRound = 0;
        gameState.currentCategory = null;
        gameState.status = 'WAITING_FOR_CATEGORY';

        for (let i = 1; i <= gameState.numberOfPlayers; i++) {
            gameState.players[i].currentAnswer = null;
        }

        gameState.currentCategories = getRandomCategories(3);
        stopTimer();
        emitStateUpdate();

        const activeSocketId = gameState.players[gameState.activePlayerTurn].socketId;
        if (activeSocketId) {
            io.to(activeSocketId).emit('choose_category', gameState.currentCategories);
        }
    });

    socket.on('end_game', () => {
        if (!socket.isAdmin || gameState.status === 'WAITING_FOR_PLAYERS') return;

        stopTimer();
        gameState.status = 'GAME_OVER';
        emitStateUpdate();
    });

    socket.on('disconnect', () => {
        console.log('A user disconnected:', socket.id);
        if (socket.playerId) {
            gameState.players[socket.playerId].connected = false;
            gameState.players[socket.playerId].socketId = null;
            emitStateUpdate();
        } else if (socket.isAdmin) {
            gameState.admin.connected = false;
            gameState.admin.socketId = null;
            emitStateUpdate();
        }
    });
});

// Load CSV and start server
function initializeGame() {
    return new Promise((resolve) => {
        db.initDB();
        db.initPlayers();

        db.loadCSV(() => {
            // Recover state if game was active
            const recoveryData = db.loadRecoveryData();
            if (recoveryData && recoveryData.meta) {
                const m = recoveryData.meta;
                // Only recover if not Game Over / Waiting
                if (m.status !== 'WAITING_FOR_PLAYERS' && m.status !== 'GAME_OVER') {
                    gameState.status = m.status;
                    gameState.currentRound = m.current_round;
                    gameState.activePlayerTurn = m.active_player_turn;
                    gameState.currentCategory = m.current_category;
                    gameState.usedCategories = JSON.parse(m.used_categories || '[]');
                    gameState.currentQuestionInRound = m.current_question_in_round;
                    gameState.numberOfPlayers = m.number_of_players || 4;
                    console.log("Crash recovery successful. Resumed from Round", m.current_round);

                    // if we were left hanging in waiting for category, we need to generate choices if they reconnect
                    if (gameState.status === 'WAITING_FOR_CATEGORY') {
                        gameState.currentCategories = getRandomCategories(3);
                    } else {
                        // If it crashed mid-question, just revert to WAITING_FOR_CATEGORY for safety edge cases
                        gameState.status = 'WAITING_FOR_CATEGORY';
                        gameState.currentQuestionInRound = Math.max(0, gameState.currentQuestionInRound - 1);
                        gameState.currentCategories = getRandomCategories(3);
                    }
                } else {
                    // Default clean boot state
                    gameState.status = 'WAITING_FOR_PLAYERS';
                    db.startNewGame(gameState.numberOfPlayers); // Resets DB to clean slate explicitly
                }
            }

            if (recoveryData && recoveryData.players) {
                recoveryData.players.forEach(pData => {
                    if (pData.id >= 1 && pData.id <= 4) {
                        gameState.players[pData.id].score = pData.score;
                    }
                });
            }

            server.listen(PORT, () => {
                console.log(`Quiz server listening at http://localhost:${PORT}`);
                resolve();
            });
        });
    });
}

if (require.main === module) {
    initializeGame();
}

module.exports = { app, server, io, initializeGame, gameState };
