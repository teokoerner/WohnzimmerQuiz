process.env.PORT = 0; // Random port for testing
process.env.NODE_ENV = 'test';

const { app, server, io, initializeGame, gameState } = require('./server');
const db = require('./db');
const { generateQrSvg } = require('./qr');
const { io: Client } = require('socket.io-client');

let adminSocket, player1Socket, player2Socket;
let port;

const waitForStateUpdate = (socket) => new Promise(resolve => {
    socket.once('state_update', resolve);
});

const waitForCondition = (socket, conditionFn) => new Promise(resolve => {
    const listener = (state) => {
        if (conditionFn(state)) {
            socket.off('state_update', listener);
            resolve(state);
        }
    };
    socket.on('state_update', listener);
});

beforeAll(async () => {

    await initializeGame();
    port = server.address().port;

    // Seed DB
    db.initDB();
    db.initPlayers();

    db.db.prepare('DELETE FROM questions').run();
    db.db.prepare('DELETE FROM asked_questions').run();

    const insertQ = db.db.prepare('INSERT INTO questions (category, question, option0, option1, option2, option3, correctIndex) VALUES (?, ?, ?, ?, ?, ?, ?)');

    // Science: 2 questions (should be filtered out)
    insertQ.run('Science', 'Q1', 'A', 'B', 'C', 'D', 0);
    insertQ.run('Science', 'Q2', 'A', 'B', 'C', 'D', 0);

    // Need at least 3 valid categories with 3+ questions each
    for (let i = 1; i <= 3; i++) insertQ.run('History', `Q${i}`, 'A', 'B', 'C', 'D', 0);
    for (let i = 1; i <= 3; i++) insertQ.run('Math', `Q${i}`, 'A', 'B', 'C', 'D', 0);
    for (let i = 1; i <= 3; i++) insertQ.run('Logic', `Q${i}`, 'A', 'B', 'C', 'D', 0);

    adminSocket = new Client(`http://localhost:${port}`);
    player1Socket = new Client(`http://localhost:${port}`);
    player2Socket = new Client(`http://localhost:${port}`);

    const connectPromise = (socket) => new Promise(resolve => socket.on('connect', resolve));
    await Promise.all([
        connectPromise(adminSocket),
        connectPromise(player1Socket),
        connectPromise(player2Socket)
    ]);

    // Register one by one to avoid race conditions and neatly wait for state updates
    adminSocket.emit('register_admin');
    await waitForStateUpdate(adminSocket);

    player1Socket.emit('register_player', { playerId: 1 });
    await waitForStateUpdate(adminSocket);

    player2Socket.emit('register_player', { playerId: 2 });
    await waitForStateUpdate(adminSocket);
});

afterAll((done) => {
    adminSocket?.disconnect();
    player1Socket?.disconnect();
    player2Socket?.disconnect();
    io?.close();
    server?.close(done);
});

// Helper to start a fresh game before a test
async function startFreshGame() {
    adminSocket.emit('start_new_game', 4);
    return await waitForCondition(adminSocket, s => s.status === 'WAITING_FOR_CATEGORY');
}

describe('Quiz Game Integration Tests', () => {

    test('4. Smart Category Querying: Filters out "Science"', async () => {
        const state = await startFreshGame();
        // Since Math, History, and Logic have 3 questions, and Science has 2,
        // Science should never be in the current categories
        expect(state.currentCategory).toBeNull();
        const choices = db.getRandomCategories(3); // Wait, currentCategories is in gameState, but not sent in state_update!

        // Wait, currentCategories is sent via choose_category to the active player!
        const p1ChoicePromise = new Promise(resolve => player1Socket.once('choose_category', resolve));
        adminSocket.emit('start_new_game', 4); // Restart to trigger it again
        const categories = await p1ChoicePromise;
        expect(categories).not.toContain('Science');
        expect(categories.length).toBe(3);
    });

    test('1. State Integrity: Invalid state triggers', async () => {
        await startFreshGame();

        // State is WAITING_FOR_CATEGORY.
        // Let's have player 1 submit an answer. Should be ignored.
        player1Socket.emit('submit_answer', 0);

        // Let's trigger state change to see what happened.
        adminSocket.emit('update_player_count', { count: 4 });
        const state1 = await waitForCondition(adminSocket, s => s.status === 'WAITING_FOR_CATEGORY');
        expect(state1.players[1].currentAnswer).toBeNull(); // Still null because submit_answer was ignored

        // Now Player 1 selects category
        player1Socket.emit('select_category', 'History');
        const state2 = await waitForCondition(adminSocket, s => s.status === 'QUESTION_READY');
        expect(state2.status).toBe('QUESTION_READY');

        // State is now QUESTION_READY. Admin starts question.
        adminSocket.emit('start_question');
        const state3 = await waitForCondition(adminSocket, s => s.status === 'QUESTION_ACTIVE');
        expect(state3.status).toBe('QUESTION_ACTIVE');

        // While QUESTION_ACTIVE, Admin tries to start question again. Should be ignored.
        adminSocket.emit('start_question');
        adminSocket.emit('update_player_count', { count: 4 });
        const state4 = await waitForCondition(adminSocket, s => s.status === 'QUESTION_ACTIVE');
        expect(state4.status).toBe('QUESTION_ACTIVE');
    });

    test('2. Turn & Answer Validation', async () => {
        await startFreshGame();

        // Status: WAITING_FOR_CATEGORY. Turn: Player 1.
        // Player 2 attempts to select category.
        player2Socket.emit('select_category', 'Logic');

        adminSocket.emit('update_player_count', { count: 4 });
        const state1 = await waitForCondition(adminSocket, s => s.status === 'WAITING_FOR_CATEGORY');
        expect(state1.status).toBe('WAITING_FOR_CATEGORY');
        expect(state1.currentCategory).toBeNull();

        // Player 1 successfully selects category
        player1Socket.emit('select_category', 'Logic');
        await waitForCondition(adminSocket, s => s.status === 'QUESTION_READY');

        // Admin starts question
        adminSocket.emit('start_question');
        await waitForCondition(adminSocket, s => s.status === 'QUESTION_ACTIVE');

        // Player 1 submits answer 0 multiple times
        player1Socket.emit('submit_answer', 0);
        player1Socket.emit('submit_answer', 1); // Should be ignored

        // Trigger a state update by admin manually to read currentAnswer
        adminSocket.emit('update_player_count', { count: 4 });
        const state2 = await waitForCondition(adminSocket, s => s.players[1].currentAnswer !== null);

        expect(state2.players[1].currentAnswer).toBe(0);

        // Player 2 submits answer, which triggers SHOWING_RESULTS
        player2Socket.emit('submit_answer', 2);

        const state3 = await waitForCondition(adminSocket, s => s.status === 'SHOWING_RESULTS');
        expect(state3.status).toBe('SHOWING_RESULTS');
    });

    test('3. Privilege Validation', async () => {
        const state = await startFreshGame();
        const initialScore = state.players[1].score;

        // Player tries to manually adjust score
        player1Socket.emit('manual_score_adjust', { playerId: 1, delta: 100 });

        adminSocket.emit('update_player_count', { count: 4 });
        const state1 = await waitForCondition(adminSocket, s => s.players[1].score === initialScore); // Will resolve eventually or timeout if score changed wildly

        // Properly wait
        expect(state1.players[1].score).toBe(initialScore);

        // Admin adjusts score correctly
        adminSocket.emit('manual_score_adjust', { playerId: 1, delta: 10 });
        const state2 = await waitForCondition(adminSocket, s => s.players[1].score === initialScore + 10);
        expect(state2.players[1].score).toBe(initialScore + 10);

        // Admin score subtraction below 0 guard
        adminSocket.emit('manual_score_adjust', { playerId: 1, delta: -20 });
        const state3 = await waitForCondition(adminSocket, s => s.players[1].score === 0);
        expect(state3.players[1].score).toBe(0);
    });

    test('5. Offline QR SVG generator returns valid SVG', () => {
        const svg = generateQrSvg('http://192.168.178.42:3000/join', { size: 256 });
        expect(svg).toContain('<svg');
        expect(svg).toContain('viewBox=');
        expect(svg).toContain('<path d="');
        expect(svg).toContain('</svg>');
    });

    test('6. Spoiler prevention: no correctIndex/correctText before SHOWING_RESULTS', async () => {
        await startFreshGame();

        const readyPromise = new Promise(resolve => adminSocket.once('question_ready', resolve));
        player1Socket.emit('select_category', 'History');
        const readyPayload = await readyPromise;
        expect(readyPayload.correctIndex).toBeUndefined();
        expect(readyPayload.correctText).toBeUndefined();
        expect(readyPayload.text).toBeUndefined();
        expect(readyPayload.options).toBeUndefined();

        const showPromise = new Promise(resolve => player1Socket.once('show_question', resolve));
        const adminShowPromise = new Promise(resolve => adminSocket.once('show_question', resolve));
        adminSocket.emit('start_question');
        const [playerQ, adminQ] = await Promise.all([showPromise, adminShowPromise]);
        expect(playerQ.correctIndex).toBeUndefined();
        expect(playerQ.correctText).toBeUndefined();
        expect(adminQ.correctIndex).toBeUndefined();
        expect(adminQ.correctText).toBeUndefined();

        // After both connected players submit, reveal payload includes correctText & correctIndex
        const revealPromise = new Promise(resolve => adminSocket.once('admin_show_results', resolve));
        player1Socket.emit('submit_answer', 0);
        player2Socket.emit('submit_answer', 1);
        const reveal = await revealPromise;
        expect(typeof reveal.correctIndex).toBe('number');
        expect(typeof reveal.correctText).toBe('string');
        expect(reveal.correctText.length).toBeGreaterThan(0);
    });

    test('7. Custom player names persist via update_player_names and register_player', async () => {
        await startFreshGame();

        adminSocket.emit('update_player_names', { 1: 'Oma', 2: 'Papa' });
        const namedState = await waitForCondition(
            adminSocket,
            s => s.players[1].name === 'Oma' && s.players[2].name === 'Papa'
        );
        expect(namedState.players[1].name).toBe('Oma');
        expect(namedState.players[2].name).toBe('Papa');
    });

    test('8. Mid-question reconnect re-delivers active question and timer', async () => {
        await startFreshGame();
        player1Socket.emit('select_category', 'Math');
        await waitForCondition(adminSocket, s => s.status === 'QUESTION_READY');
        adminSocket.emit('start_question');
        await waitForCondition(adminSocket, s => s.status === 'QUESTION_ACTIVE');

        // Simulate a fresh player socket reconnecting as player 1
        const reconnected = new Client(`http://localhost:${port}`);
        await new Promise(resolve => reconnected.on('connect', resolve));

        const showPromise = new Promise(resolve => reconnected.once('show_question', resolve));
        const timerPromise = new Promise(resolve => reconnected.once('timer_update', resolve));
        reconnected.emit('register_player', { playerId: 1 });

        const [q, t] = await Promise.all([showPromise, timerPromise]);
        expect(typeof q.text).toBe('string');
        expect(q.options.length).toBe(4);
        expect(q.correctIndex).toBeUndefined();
        expect(t.timeLeft).toBeGreaterThan(0);

        reconnected.disconnect();
        await new Promise(r => setTimeout(r, 80));
        // Re-register original player1Socket so subsequent tests have it online
        player1Socket.emit('register_player', { playerId: 1 });
        await waitForCondition(adminSocket, s => s.players[1].connected === true);
    });

    test('9. Host rescue controls: pause, extend, skip (and NO Reveal Now)', async () => {
        await startFreshGame();
        player1Socket.emit('select_category', 'Logic');
        await waitForCondition(adminSocket, s => s.status === 'QUESTION_READY');
        adminSocket.emit('start_question');
        await waitForCondition(adminSocket, s => s.status === 'QUESTION_ACTIVE');

        // Non-admin cannot pause or extend
        player1Socket.emit('toggle_pause_timer');
        player1Socket.emit('extend_timer');
        await new Promise(r => setTimeout(r, 50));
        expect(gameState.timerPaused).toBe(false);

        // Admin pauses and extends
        adminSocket.emit('toggle_pause_timer');
        const pausedState = await waitForCondition(adminSocket, s => s.timerPaused === true);
        expect(pausedState.timerPaused).toBe(true);

        const beforeExtend = pausedState.timerTimeLeft;
        adminSocket.emit('extend_timer');
        const extendedState = await waitForCondition(adminSocket, s => s.timerTimeLeft === beforeExtend + 10);
        expect(extendedState.timerTimeLeft).toBe(beforeExtend + 10);

        // Admin emits force_show_results (must NOT exist / must NOT change state)
        adminSocket.emit('force_show_results');
        await new Promise(r => setTimeout(r, 60));
        expect(gameState.status).toBe('QUESTION_ACTIVE');

        // Admin skips question -> returns to QUESTION_READY without advancing question count
        const prevQNum = gameState.currentQuestionInRound;
        adminSocket.emit('skip_question');
        const skippedState = await waitForCondition(adminSocket, s => s.status === 'QUESTION_READY');
        expect(skippedState.currentQuestionInRound).toBe(prevQNum);
    });

    test('10. Tie-Breaker (Stechen): only tied players answer and break the tie', async () => {
        // Ensure plenty of fresh questions exist for tie-breaker
        db.db.prepare('DELETE FROM asked_questions').run();
        const insertQ = db.db.prepare('INSERT OR IGNORE INTO questions (category, question, option0, option1, option2, option3, correctIndex) VALUES (?, ?, ?, ?, ?, ?, ?)');
        for (let i = 1; i <= 4; i++) insertQ.run('Bonus', `BonusQ${i}`, 'Right', 'Wrong1', 'Wrong2', 'Wrong3', 0);

        // Connect player 3 (spectator during tie between 1 and 2)
        const player3Socket = new Client(`http://localhost:${port}`);
        await new Promise(resolve => player3Socket.on('connect', resolve));
        player3Socket.emit('register_player', { playerId: 3, name: 'Spectator' });
        await waitForCondition(adminSocket, s => s.players[3].connected === true);

        await startFreshGame();
        // Set scores: P1=5, P2=5, P3=2
        adminSocket.emit('manual_score_adjust', { playerId: 1, delta: 5 });
        adminSocket.emit('manual_score_adjust', { playerId: 2, delta: 5 });
        adminSocket.emit('manual_score_adjust', { playerId: 3, delta: 2 });
        await waitForCondition(adminSocket, s => s.players[1].score === 5 && s.players[2].score === 5 && s.players[3].score === 2);

        // End game -> tie between 1 and 2
        adminSocket.emit('end_game');
        const overState = await waitForCondition(adminSocket, s => s.status === 'GAME_OVER');
        expect(overState.tiedLeaders.sort()).toEqual([1, 2]);

        // Start tie-breaker
        adminSocket.emit('start_tiebreaker');
        const tieReady = await waitForCondition(adminSocket, s => s.status === 'QUESTION_READY' && s.isTieBreaker === true);
        expect(tieReady.tieBreakerPlayers.sort()).toEqual([1, 2]);

        adminSocket.emit('start_question');
        await waitForCondition(adminSocket, s => s.status === 'QUESTION_ACTIVE' && s.isTieBreaker === true);

        // Player 3 (not tied) tries to answer -> ignored
        player3Socket.emit('submit_answer', 0);
        await new Promise(r => setTimeout(r, 50));
        expect(gameState.players[3].currentAnswer).toBeNull();

        // Only P1 and P2 need to answer to trigger SHOWING_RESULTS
        const correctIdx = gameState.currentQuestion.correctIndex;
        const wrongIdx = (correctIdx + 1) % 4;
        player1Socket.emit('submit_answer', correctIdx);
        player2Socket.emit('submit_answer', wrongIdx);

        const resState = await waitForCondition(adminSocket, s => s.status === 'SHOWING_RESULTS');
        expect(resState.players[1].score).toBe(6);
        expect(resState.players[2].score).toBe(5);
        expect(resState.players[3].score).toBe(2);

        // Advancing from tie-breaker returns to GAME_OVER with sole leader P1
        adminSocket.emit('next_state');
        const finalState = await waitForCondition(adminSocket, s => s.status === 'GAME_OVER' && s.isTieBreaker === false);
        expect(finalState.tiedLeaders).toEqual([1]);

        player3Socket.disconnect();
    });

    test('11. Double-points final round and custom question insertion', async () => {
        db.db.prepare('DELETE FROM asked_questions').run();

        // Add custom question
        const resPromise = new Promise(resolve => adminSocket.once('custom_question_result', resolve));
        adminSocket.emit('add_custom_question', {
            category: 'Familie',
            question: 'Wer mag Plätzchen am liebsten?',
            correct: 'Alle',
            wrong1: 'Niemand',
            wrong2: 'Der Hund',
            wrong3: 'Der Baum'
        });
        const customRes = await resPromise;
        expect(customRes.ok).toBe(true);

        // Configure 1 round x 1 question, doubleFinalRound=true
        adminSocket.emit('update_settings', { totalRounds: 1, questionsPerRound: 1, doubleFinalRound: true });
        await waitForCondition(adminSocket, s => s.settings.totalRounds === 1 && s.settings.questionsPerRound === 1);

        await startFreshGame();
        player1Socket.emit('select_category', 'History');
        await waitForCondition(adminSocket, s => s.status === 'QUESTION_READY');
        adminSocket.emit('start_question');
        await waitForCondition(adminSocket, s => s.status === 'QUESTION_ACTIVE');

        const correctIdx = gameState.currentQuestion.correctIndex;
        const wrongIdx = (correctIdx + 1) % 4;
        player1Socket.emit('submit_answer', correctIdx);
        player2Socket.emit('submit_answer', wrongIdx);

        const endState = await waitForCondition(adminSocket, s => s.status === 'SHOWING_RESULTS');
        expect(endState.players[1].score).toBe(2); // Double points in final round!
        expect(endState.players[2].score).toBe(0);
    });

    test('12. QR endpoints and TV display network_info push', async () => {
        const netRes = await fetch(`http://localhost:${port}/api/network-info`);
        expect(netRes.status).toBe(200);
        const netData = await netRes.json();
        expect(netData.url).toMatch(/^http:\/\/.+:\d+\/join$/);
        expect(netData.qrSvg).toContain('<svg');
        expect(netData.qrSvg).toContain('</svg>');

        const svgRes = await fetch(`http://localhost:${port}/api/qr.svg`);
        expect(svgRes.status).toBe(200);
        expect(svgRes.headers.get('content-type')).toContain('image/svg+xml');
        const svgBody = await svgRes.text();
        expect(svgBody).toContain('<svg');

        const tvSocket = new Client(`http://localhost:${port}`);
        await new Promise(resolve => tvSocket.on('connect', resolve));
        const infoPromise = new Promise(resolve => tvSocket.once('network_info', resolve));
        tvSocket.emit('register_display');
        const info = await infoPromise;
        expect(info.qrSvg).toContain('<svg');
        expect(info.url).toContain('/join');
        tvSocket.disconnect();
    });

    test('13. Wins leaderboard: sole winner +1 once, unresolved tie 0, confirmed tie +1 each', async () => {
        // Normalize baseline wins via hard reset then re-register players
        adminSocket.emit('hard_reset');
        await waitForCondition(adminSocket, s => s.status === 'WAITING_FOR_PLAYERS' && s.players[1].wins === 0);
        player1Socket.emit('register_player', { playerId: 1, name: 'Anna' });
        player2Socket.emit('register_player', { playerId: 2, name: 'Ben' });
        await waitForCondition(adminSocket, s => s.players[1].connected && s.players[2].connected);

        // Game 1: Anna wins solo
        await startFreshGame();
        adminSocket.emit('manual_score_adjust', { playerId: 1, delta: 4 });
        adminSocket.emit('manual_score_adjust', { playerId: 2, delta: 1 });
        await waitForCondition(adminSocket, s => s.players[1].score === 4 && s.players[2].score === 1);
        adminSocket.emit('end_game');
        const g1 = await waitForCondition(adminSocket, s => s.status === 'GAME_OVER');
        expect(g1.players[1].wins).toBe(1);
        expect(g1.players[2].wins).toBe(0);

        // Calling confirm_tie / end_game again must NOT double-count wins
        adminSocket.emit('confirm_tie');
        adminSocket.emit('end_game');
        await new Promise(r => setTimeout(r, 60));
        expect(gameState.players[1].wins).toBe(1);

        // Game 2: Tie between Anna and Ben -> unresolved awards no wins
        await startFreshGame();
        adminSocket.emit('manual_score_adjust', { playerId: 1, delta: 3 });
        adminSocket.emit('manual_score_adjust', { playerId: 2, delta: 3 });
        await waitForCondition(adminSocket, s => s.players[1].score === 3 && s.players[2].score === 3);
        adminSocket.emit('end_game');
        const g2Unresolved = await waitForCondition(adminSocket, s => s.status === 'GAME_OVER');
        expect(g2Unresolved.players[1].wins).toBe(1);
        expect(g2Unresolved.players[2].wins).toBe(0);

        // Confirm tie -> both get +1 win
        adminSocket.emit('confirm_tie');
        const g2Confirmed = await waitForCondition(adminSocket, s => s.tieConfirmed === true);
        expect(g2Confirmed.players[1].wins).toBe(2);
        expect(g2Confirmed.players[2].wins).toBe(1);
    });

    test('14. Soft Reset kills active session but keeps players, names, wins, and asked_questions', async () => {
        // Ensure at least 1 asked question exists in DB
        const qRow = db.db.prepare('SELECT id FROM questions LIMIT 1').get();
        db.markQuestionAsked(qRow.id);
        const askedBefore = db.db.prepare('SELECT COUNT(*) as c FROM asked_questions').get().c;
        expect(askedBefore).toBeGreaterThan(0);

        await startFreshGame();
        adminSocket.emit('manual_score_adjust', { playerId: 1, delta: 5 });
        await waitForCondition(adminSocket, s => s.players[1].score === 5);

        const winsBefore = gameState.players[1].wins;
        const totalBefore = gameState.players[1].totalPoints;
        expect(winsBefore).toBeGreaterThan(0);
        expect(totalBefore).toBeGreaterThanOrEqual(5);

        adminSocket.emit('soft_reset');
        const lobbyState = await waitForCondition(adminSocket, s => s.status === 'WAITING_FOR_PLAYERS');
        expect(lobbyState.players[1].score).toBe(0);
        expect(lobbyState.players[1].wins).toBe(winsBefore);
        expect(lobbyState.players[1].totalPoints).toBe(totalBefore);
        expect(lobbyState.players[1].name).toBe('Anna');
        expect(lobbyState.players[1].connected).toBe(true);
        expect(lobbyState.lastRoundStandings.length).toBeGreaterThan(0);
        expect(lobbyState.lastRoundStandings[0].score).toBe(5);

        const askedAfter = db.db.prepare('SELECT COUNT(*) as c FROM asked_questions').get().c;
        expect(askedAfter).toBe(askedBefore);
    });

    test('15. Hard Reset clears asked_questions, players, names, wins, totalPoints, and emits hard_reset', async () => {
        const hardResetPromise = new Promise(resolve => player1Socket.once('hard_reset', resolve));
        const resetStatePromise = waitForCondition(
            adminSocket,
            s => s.status === 'WAITING_FOR_PLAYERS' && s.players[1].wins === 0 && s.players[1].name === 'Spieler 1'
        );
        adminSocket.emit('hard_reset');
        const [, resetState] = await Promise.all([hardResetPromise, resetStatePromise]);
        expect(resetState.players[1].score).toBe(0);
        expect(resetState.players[1].totalPoints).toBe(0);
        expect(resetState.players[1].wins).toBe(0);
        expect(resetState.players[1].name).toBe('Spieler 1');
        expect(resetState.players[1].connected).toBe(false);
        expect(resetState.lastRoundStandings).toEqual([]);

        const askedAfter = db.db.prepare('SELECT COUNT(*) as c FROM asked_questions').get().c;
        expect(askedAfter).toBe(0);

        const dbPlayer1 = db.db.prepare('SELECT score, wins, total_points, name FROM players WHERE id = 1').get();
        expect(dbPlayer1).toEqual({ score: 0, wins: 0, total_points: 0, name: 'Spieler 1' });
    });

    test('16. HTML routes disable browser caching via Cache-Control: no-store', async () => {
        for (const route of ['/admin', '/tv', '/join', '/player/1']) {
            const res = await fetch(`http://localhost:${port}${route}`);
            expect(res.status).toBe(200);
            expect(res.headers.get('cache-control')).toContain('no-store');
        }
    });
});
