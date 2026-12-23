process.env.PORT = 0;
process.env.NODE_ENV = 'test';

const { server, io, initializeGame, gameState } = require('./server');
const db = require('./db');
const { io: Client } = require('socket.io-client');

let adminSocket, player1Socket, player2Socket;
let port;

const waitForStateUpdate = (socket) => new Promise(resolve => {
    socket.once('state_update', resolve);
});

const waitForCondition = (socket, conditionFn, timeoutMs = 4000) => new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
        socket.off('state_update', listener);
        reject(new Error('Timed out waiting for state_update condition'));
    }, timeoutMs);
    const listener = (state) => {
        if (conditionFn(state)) {
            clearTimeout(timer);
            socket.off('state_update', listener);
            resolve(state);
        }
    };
    socket.on('state_update', listener);
});

const waitForEvent = (socket, eventName, timeoutMs = 4000) => new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
        reject(new Error(`Timed out waiting for event "${eventName}"`));
    }, timeoutMs);
    socket.once(eventName, (payload) => {
        clearTimeout(timer);
        resolve(payload);
    });
});

function seedFreshQuestions() {
    db.db.prepare('DELETE FROM asked_questions').run();
    db.db.prepare('DELETE FROM questions').run();
    const insertQ = db.db.prepare(
        'INSERT INTO questions (category, question, option0, option1, option2, option3, correctIndex) VALUES (?, ?, ?, ?, ?, ?, 0)'
    );
    for (const cat of ['CatA', 'CatB', 'CatC', 'CatD']) {
        for (let i = 1; i <= 4; i++) {
            insertQ.run(cat, `${cat} Q${i}`, 'Correct', 'Wrong1', 'Wrong2', 'Wrong3');
        }
    }
    // Single-question category for exhaustion tests
    insertQ.run('Tiny', 'Tiny Q1', 'Correct', 'Wrong1', 'Wrong2', 'Wrong3');
}

async function connectClient() {
    const sock = new Client(`http://localhost:${port}`, { forceNew: true });
    await new Promise(resolve => sock.on('connect', resolve));
    return sock;
}

async function setupLobbyPlayers() {
    adminSocket.emit('hard_reset');
    await waitForCondition(adminSocket, s => s.status === 'WAITING_FOR_PLAYERS' && s.players[1].connected === false);

    seedFreshQuestions();

    player1Socket.emit('register_player', { playerId: 1, name: 'Mia' });
    await waitForCondition(adminSocket, s => s.players[1].connected === true && s.players[1].name === 'Mia');

    player2Socket.emit('register_player', { playerId: 2, name: 'Max' });
    await waitForCondition(adminSocket, s => s.players[2].connected === true && s.players[2].name === 'Max');
}

beforeAll(async () => {
    await initializeGame();
    port = server.address().port;

    adminSocket = await connectClient();
    player1Socket = await connectClient();
    player2Socket = await connectClient();

    adminSocket.emit('register_admin');
    await waitForStateUpdate(adminSocket);
});

beforeEach(async () => {
    await setupLobbyPlayers();
});

afterAll((done) => {
    adminSocket?.disconnect();
    player1Socket?.disconnect();
    player2Socket?.disconnect();
    io?.close();
    server?.close(done);
});

describe('WohnzimmerDuell Core Flow & Edge Cases', () => {
    test('Full multi-round flow: config -> join -> start -> 2x2 questions -> turn rotation -> GAME_OVER -> new game', async () => {
        // 1. Admin configures 2 rounds x 2 questions, double final round
        adminSocket.emit('update_settings', {
            totalRounds: 2,
            questionsPerRound: 2,
            questionDuration: 15,
            doubleFinalRound: true
        });
        await waitForCondition(
            adminSocket,
            s => s.settings.totalRounds === 2 && s.settings.questionsPerRound === 2 && s.settings.doubleFinalRound === true
        );

        // 2. Start new game with 2 players
        const p1ChoosePromise = waitForEvent(player1Socket, 'choose_category');
        adminSocket.emit('start_new_game', 2);
        const [startState, p1Categories] = await Promise.all([
            waitForCondition(adminSocket, s => s.status === 'WAITING_FOR_CATEGORY'),
            p1ChoosePromise
        ]);
        expect(startState.currentRound).toBe(1);
        expect(startState.activePlayerTurn).toBe(1);
        expect(p1Categories.length).toBe(3);

        // Round 1: Player 1 picks category and plays 2 questions
        player1Socket.emit('select_category', p1Categories[0]);
        await waitForCondition(adminSocket, s => s.status === 'QUESTION_READY' && s.currentQuestionInRound === 1);

        // R1 Q1: P1 correct (+1), P2 wrong (+0)
        adminSocket.emit('start_question');
        await waitForCondition(adminSocket, s => s.status === 'QUESTION_ACTIVE');
        let correctIdx = gameState.currentQuestion.correctIndex;
        player1Socket.emit('submit_answer', correctIdx);
        player2Socket.emit('submit_answer', (correctIdx + 1) % 4);
        const r1q1 = await waitForCondition(adminSocket, s => s.status === 'SHOWING_RESULTS');
        expect(r1q1.players[1].score).toBe(1);
        expect(r1q1.players[2].score).toBe(0);

        // Advance to R1 Q2 (same category, same round)
        adminSocket.emit('next_state');
        await waitForCondition(adminSocket, s => s.status === 'QUESTION_READY' && s.currentQuestionInRound === 2);
        adminSocket.emit('start_question');
        await waitForCondition(adminSocket, s => s.status === 'QUESTION_ACTIVE');
        correctIdx = gameState.currentQuestion.correctIndex;
        player1Socket.emit('submit_answer', correctIdx);
        player2Socket.emit('submit_answer', correctIdx);
        const r1q2 = await waitForCondition(adminSocket, s => s.status === 'SHOWING_RESULTS');
        expect(r1q2.players[1].score).toBe(2);
        expect(r1q2.players[2].score).toBe(1);

        // Advance to Round 2 -> turn rotates to Player 2
        const p2ChoosePromise = waitForEvent(player2Socket, 'choose_category');
        adminSocket.emit('next_state');
        const [r2State, p2Categories] = await Promise.all([
            waitForCondition(adminSocket, s => s.status === 'WAITING_FOR_CATEGORY' && s.currentRound === 2),
            p2ChoosePromise
        ]);
        expect(r2State.activePlayerTurn).toBe(2);
        expect(r2State.currentQuestionInRound).toBe(0);
        expect(p2Categories).not.toContain(p1Categories[0]);

        // Round 2 (Final round = DOUBLE POINTS): P2 picks category
        player2Socket.emit('select_category', p2Categories[0]);
        await waitForCondition(adminSocket, s => s.status === 'QUESTION_READY' && s.currentQuestionInRound === 1);

        // R2 Q1: P2 correct (+2), P1 wrong (+0)
        adminSocket.emit('start_question');
        await waitForCondition(adminSocket, s => s.status === 'QUESTION_ACTIVE');
        correctIdx = gameState.currentQuestion.correctIndex;
        player1Socket.emit('submit_answer', (correctIdx + 1) % 4);
        player2Socket.emit('submit_answer', correctIdx);
        const r2q1 = await waitForCondition(adminSocket, s => s.status === 'SHOWING_RESULTS');
        expect(r2q1.players[1].score).toBe(2);
        expect(r2q1.players[2].score).toBe(3);

        // R2 Q2: P2 correct (+2), P1 wrong (+0)
        adminSocket.emit('next_state');
        await waitForCondition(adminSocket, s => s.status === 'QUESTION_READY' && s.currentQuestionInRound === 2);
        adminSocket.emit('start_question');
        await waitForCondition(adminSocket, s => s.status === 'QUESTION_ACTIVE');
        correctIdx = gameState.currentQuestion.correctIndex;
        player1Socket.emit('submit_answer', (correctIdx + 1) % 4);
        player2Socket.emit('submit_answer', correctIdx);
        const r2q2 = await waitForCondition(adminSocket, s => s.status === 'SHOWING_RESULTS');
        expect(r2q2.players[1].score).toBe(2);
        expect(r2q2.players[2].score).toBe(5);

        // Advance to GAME_OVER -> Player 2 wins (+1 win)
        adminSocket.emit('next_state');
        const overState = await waitForCondition(adminSocket, s => s.status === 'GAME_OVER');
        expect(overState.tiedLeaders).toEqual([2]);
        expect(overState.players[2].wins).toBe(1);
        expect(overState.players[1].wins).toBe(0);

        // Start a brand-new game -> scores reset, names/wins/totalPoints preserved
        adminSocket.emit('start_new_game', 2);
        const newGame = await waitForCondition(adminSocket, s => s.status === 'WAITING_FOR_CATEGORY' && s.currentRound === 1);
        expect(newGame.activePlayerTurn).toBe(1);
        expect(newGame.players[1].score).toBe(0);
        expect(newGame.players[2].score).toBe(0);
        expect(newGame.players[2].wins).toBe(1);
        expect(newGame.players[2].totalPoints).toBe(5);
        expect(newGame.players[1].name).toBe('Mia');
        expect(newGame.players[2].name).toBe('Max');
    });

    test('Admin can pick a category as a rescue control on behalf of a disconnected player', async () => {
        adminSocket.emit('start_new_game', 2);
        await waitForCondition(adminSocket, s => s.status === 'WAITING_FOR_CATEGORY');

        // Non-active player (P2) is still blocked
        player2Socket.emit('select_category', 'CatA');
        await new Promise(r => setTimeout(r, 40));
        expect(gameState.status).toBe('WAITING_FOR_CATEGORY');

        // Admin picks category on behalf of P1
        adminSocket.emit('select_category', 'CatA');
        const ready = await waitForCondition(adminSocket, s => s.status === 'QUESTION_READY');
        expect(ready.currentCategory).toBe('CatA');
        expect(ready.currentQuestionInRound).toBe(1);
    });

    test('select_category guards against invalid/empty category without polluting usedCategories', async () => {
        adminSocket.emit('start_new_game', 2);
        await waitForCondition(adminSocket, s => s.status === 'WAITING_FOR_CATEGORY');

        const errPromise1 = waitForEvent(adminSocket, 'admin_error');
        player1Socket.emit('select_category', '');
        const err1 = await errPromise1;
        expect(err1.message).toContain('Ungültige');
        expect(gameState.status).toBe('WAITING_FOR_CATEGORY');
        expect(gameState.usedCategories).toEqual([]);

        const errPromise2 = waitForEvent(adminSocket, 'admin_error');
        player1Socket.emit('select_category', 'NonExistentCategory');
        const err2 = await errPromise2;
        expect(err2.message).toContain('NonExistentCategory');
        expect(gameState.status).toBe('WAITING_FOR_CATEGORY');
        expect(gameState.currentCategory).toBeNull();
        expect(gameState.usedCategories).toEqual([]);
    });

    test('Mid-question disconnect of unanswered eligible player auto-pauses timer and notifies admin', async () => {
        adminSocket.emit('start_new_game', 2);
        await waitForCondition(adminSocket, s => s.status === 'WAITING_FOR_CATEGORY');
        player1Socket.emit('select_category', 'CatA');
        await waitForCondition(adminSocket, s => s.status === 'QUESTION_READY');
        adminSocket.emit('start_question');
        await waitForCondition(adminSocket, s => s.status === 'QUESTION_ACTIVE');

        // Use a dedicated temporary socket for player 2 so we can disconnect it cleanly
        const tempP2 = await connectClient();
        tempP2.emit('register_player', { playerId: 2, name: 'Max' });
        await waitForCondition(adminSocket, s => s.players[2].connected === true);

        const errPromise = waitForEvent(adminSocket, 'admin_error');
        const timerPausePromise = waitForEvent(adminSocket, 'timer_update');
        tempP2.disconnect();

        const [err, tUpdate] = await Promise.all([errPromise, timerPausePromise]);
        expect(err.message).toContain('Max');
        expect(err.message).toContain('pausiert');
        expect(tUpdate.paused).toBe(true);
        expect(gameState.timerPaused).toBe(true);

        // Reconnect original player2Socket for subsequent tests
        player2Socket.emit('register_player', { playerId: 2, name: 'Max' });
        await waitForCondition(adminSocket, s => s.players[2].connected === true);
    });

    test('Settings and activeCategories persist in SQLite across soft reset and clear on hard reset', async () => {
        adminSocket.emit('update_settings', {
            totalRounds: 7,
            questionsPerRound: 4,
            questionDuration: 30,
            doubleFinalRound: false
        });
        adminSocket.emit('update_active_categories', ['CatA', 'CatB']);
        await waitForCondition(
            adminSocket,
            s => s.settings.totalRounds === 7 && s.settings.questionDuration === 30 && s.settings.doubleFinalRound === false
        );

        let meta = db.loadRecoveryData().meta;
        expect(JSON.parse(meta.settings_json)).toMatchObject({
            totalRounds: 7,
            questionsPerRound: 4,
            questionDuration: 30,
            doubleFinalRound: false
        });
        expect(JSON.parse(meta.active_categories)).toEqual(['CatA', 'CatB']);

        // Soft reset keeps settings & activeCategories
        adminSocket.emit('soft_reset');
        await waitForCondition(adminSocket, s => s.status === 'WAITING_FOR_PLAYERS');
        meta = db.loadRecoveryData().meta;
        expect(JSON.parse(meta.settings_json).totalRounds).toBe(7);
        expect(JSON.parse(meta.active_categories)).toEqual(['CatA', 'CatB']);
        expect(gameState.activeCategories).toEqual(['CatA', 'CatB']);

        // Hard reset clears activeCategories
        adminSocket.emit('hard_reset');
        await waitForCondition(adminSocket, s => s.status === 'WAITING_FOR_PLAYERS' && s.players[1].connected === false);
        expect(gameState.activeCategories).toEqual([]);
        meta = db.loadRecoveryData().meta;
        expect(JSON.parse(meta.active_categories)).toEqual([]);
    });

    test('Settings and player count are clamped to safe bounds', async () => {
        adminSocket.emit('update_settings', {
            totalRounds: 99,
            questionsPerRound: 0,
            questionDuration: 2
        });
        adminSocket.emit('update_player_count', { count: 99 });
        const s = await waitForCondition(adminSocket, st => st.numberOfPlayers === 8 && st.settings.totalRounds === 15);
        expect(s.settings.totalRounds).toBe(15);
        expect(s.settings.questionsPerRound).toBe(1);
        expect(s.settings.questionDuration).toBe(5);
    });

    test('Timer expiry ends QUESTION_ACTIVE automatically when not all players answer', async () => {
        adminSocket.emit('start_new_game', 2);
        await waitForCondition(adminSocket, s => s.status === 'WAITING_FOR_CATEGORY');
        player1Socket.emit('select_category', 'CatA');
        await waitForCondition(adminSocket, s => s.status === 'QUESTION_READY');
        adminSocket.emit('start_question');
        await waitForCondition(adminSocket, s => s.status === 'QUESTION_ACTIVE');

        // Player 1 answers correctly; Player 2 does NOT answer
        const correctIdx = gameState.currentQuestion.correctIndex;
        player1Socket.emit('submit_answer', correctIdx);
        await waitForCondition(adminSocket, s => s.players[1].currentAnswer === correctIdx);

        // Fast-forward remaining timer to 1 second so the next interval tick expires it
        gameState.timerTimeLeft = 1;
        const resultState = await waitForCondition(adminSocket, s => s.status === 'SHOWING_RESULTS', 3000);
        expect(resultState.players[1].score).toBe(1);
        expect(resultState.players[2].score).toBe(0);
    });

    test('skip_question falls back to another category when current is empty, and returns to WAITING_FOR_CATEGORY when DB is exhausted', async () => {
        adminSocket.emit('start_new_game', 2);
        await waitForCondition(adminSocket, s => s.status === 'WAITING_FOR_CATEGORY');
        adminSocket.emit('select_category', 'Tiny');
        await waitForCondition(adminSocket, s => s.status === 'QUESTION_READY' && s.currentCategory === 'Tiny');

        // Fallback to another category when 'Tiny' has no more unplayed questions
        const fallbackErrPromise = waitForEvent(adminSocket, 'admin_error');
        adminSocket.emit('skip_question');
        const fallbackErr = await fallbackErrPromise;
        const fallbackState = await waitForCondition(adminSocket, s => s.status === 'QUESTION_READY' && s.currentCategory !== 'Tiny');
        expect(fallbackErr.message).toContain('Ersatzfrage');
        expect(fallbackState.currentCategory).not.toBe('Tiny');

        // Exhaust all remaining questions in DB, then skip -> safely returns to WAITING_FOR_CATEGORY
        const allIds = db.db.prepare('SELECT id FROM questions').all().map(r => r.id);
        for (const id of allIds) db.markQuestionAsked(id);

        const emptyErrPromise = waitForEvent(adminSocket, 'admin_error');
        adminSocket.emit('skip_question');
        const emptyErr = await emptyErrPromise;
        const recoveryState = await waitForCondition(adminSocket, s => s.status === 'WAITING_FOR_CATEGORY');
        expect(emptyErr.message).toContain('Keine weiteren ungespielten Fragen');
        expect(recoveryState.status).toBe('WAITING_FOR_CATEGORY');
    });

    test('skip_turn rotates activePlayerTurn for admin and blocks non-admin callers', async () => {
        adminSocket.emit('start_new_game', 2);
        await waitForCondition(adminSocket, s => s.status === 'WAITING_FOR_CATEGORY' && s.activePlayerTurn === 1);

        // Non-admin cannot skip turn
        player2Socket.emit('skip_turn');
        await new Promise(r => setTimeout(r, 40));
        expect(gameState.activePlayerTurn).toBe(1);

        // Admin skips P1 -> turn passes to P2 and emits choose_category
        const p2ChoosePromise = waitForEvent(player2Socket, 'choose_category');
        adminSocket.emit('skip_turn');
        const [newState, cats] = await Promise.all([
            waitForCondition(adminSocket, s => s.activePlayerTurn === 2),
            p2ChoosePromise
        ]);
        expect(newState.activePlayerTurn).toBe(2);
        expect(cats.length).toBe(3);
    });

    test('Reconnect recovery re-delivers choose_category and question_ended', async () => {
        // 1. WAITING_FOR_CATEGORY reconnect for active player
        adminSocket.emit('start_new_game', 2);
        await waitForCondition(adminSocket, s => s.status === 'WAITING_FOR_CATEGORY');

        const reconnectedP1 = await connectClient();
        const choosePromise = waitForEvent(reconnectedP1, 'choose_category');
        reconnectedP1.emit('register_player', { playerId: 1 });
        const cats = await choosePromise;
        expect(cats.length).toBe(3);

        // 2. SHOWING_RESULTS reconnect for player and admin
        adminSocket.emit('select_category', cats[0]);
        await waitForCondition(adminSocket, s => s.status === 'QUESTION_READY');
        adminSocket.emit('start_question');
        await waitForCondition(adminSocket, s => s.status === 'QUESTION_ACTIVE');
        reconnectedP1.emit('submit_answer', 0);
        player2Socket.emit('submit_answer', 1);
        await waitForCondition(adminSocket, s => s.status === 'SHOWING_RESULTS');

        const reconnectedP2 = await connectClient();
        const revealPromise = waitForEvent(reconnectedP2, 'question_ended');
        reconnectedP2.emit('register_player', { playerId: 2 });
        const reveal = await revealPromise;
        expect(typeof reveal.correctIndex).toBe('number');
        expect(typeof reveal.correctText).toBe('string');

        reconnectedP1.disconnect();
        reconnectedP2.disconnect();
    });

    test('loadCSV parses real questions.csv with quotes, UTF-8 BOM, and internal commas intact', async () => {
        db.db.prepare('DELETE FROM asked_questions').run();
        db.db.prepare('DELETE FROM questions').run();

        await new Promise(resolve => db.loadCSV(resolve));

        const total = db.db.prepare('SELECT COUNT(*) as c FROM questions').get().c;
        expect(total).toBe(1496);

        // Header row must not be inserted
        const headerLeak = db.db.prepare(
            "SELECT COUNT(*) as c FROM questions WHERE category LIKE '%Kategorie%'"
        ).get().c;
        expect(headerLeak).toBe(0);

        // No stray surrounding quotes on category/question/options
        const quoted = db.db.prepare(
            `SELECT COUNT(*) as c FROM questions WHERE category LIKE '"%' OR question LIKE '"%' OR option0 LIKE '"%'`
        ).get().c;
        expect(quoted).toBe(0);

        // Internal commas inside quoted question and answer text are preserved
        const commaQ = db.db.prepare(
            "SELECT question, option0 FROM questions WHERE question LIKE '%1,65 Milliarden%'"
        ).get();
        expect(commaQ).toBeDefined();
        expect(commaQ.option0).toBe('Google');

        const commaA = db.db.prepare(
            "SELECT option0 FROM questions WHERE question LIKE '%Vagusnerv%'"
        ).get();
        expect(commaA).toBeDefined();
        expect(commaA.option0).toBe('Der längste Hirnnerv zu Herz, Lunge und Darm');
    });
});
