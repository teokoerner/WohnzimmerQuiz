process.env.PORT = 0; // Random port for testing
process.env.NODE_ENV = 'test';

const { app, server, io, initializeGame, gameState } = require('./server');
const db = require('./db');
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
});
