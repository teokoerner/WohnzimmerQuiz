const Database = require('better-sqlite3');
const fs = require('fs');
const csv = require('csv-parser');
const path = require('path');

const dbPath = process.env.NODE_ENV === 'test' ? ':memory:' : path.join(__dirname, 'quiz.db');
const db = new Database(dbPath);

// Initialize Database Schema
function initDB() {
    db.exec(`
        CREATE TABLE IF NOT EXISTS questions (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            category TEXT,
            question TEXT,
            option0 TEXT,
            option1 TEXT,
            option2 TEXT,
            option3 TEXT,
            correctIndex INTEGER
        );
        CREATE TABLE IF NOT EXISTS players (
            id INTEGER PRIMARY KEY,
            score INTEGER DEFAULT 0
        );
        CREATE TABLE IF NOT EXISTS asked_questions (
            question_id INTEGER,
            FOREIGN KEY(question_id) REFERENCES questions(id)
        );
        CREATE TABLE IF NOT EXISTS game_meta (
            id INTEGER PRIMARY KEY CHECK (id = 1),
            current_round INTEGER,
            active_player_turn INTEGER,
            current_category TEXT,
            current_question_in_round INTEGER,
            number_of_players INTEGER,
            status TEXT,
            used_categories TEXT DEFAULT ''
        );
    `);

    // Migration: add column to existing databases
    try {
        db.exec("ALTER TABLE game_meta ADD COLUMN used_categories TEXT DEFAULT '';");
    } catch (e) {
        // Column likely already exists
    }
}

// Ensure pre-populated players row 1-4 exist
function initPlayers() {
    const check = db.prepare('SELECT count(*) as count FROM players').get();
    if (check.count === 0) {
        const stmt = db.prepare('INSERT INTO players (id, score) VALUES (?, 0)');
        const insertMany = db.transaction(() => {
            for (let i = 1; i <= 4; i++) stmt.run(i);
        });
        insertMany();
    }
}

// Load CSV if questions table is empty
function loadCSV(callback) {
    const check = db.prepare('SELECT count(*) as count FROM questions').get();
    if (check.count > 0) {
        console.log('Database already populated with questions.');
        return callback();
    }

    const insert = db.prepare(`
        INSERT INTO questions (category, question, option0, option1, option2, option3, correctIndex) 
        VALUES (@Category, @Question, @Option0, @Option1, @Option2, @Option3, @CorrectIndex)
    `);

    const rows = [];
    fs.createReadStream(path.join(__dirname, 'questions.csv'))
        .pipe(csv({ headers: false }))
        .on('data', (data) => {
            const vals = Object.values(data);
            if (!vals[0] || vals[0].toLowerCase().includes('category') || vals[0].toLowerCase().includes('question')) return; // skip headers

            let category = "Allgemein";
            let qText, right, w1, w2, w3;

            if (vals.length >= 6) {
                // Contains Category: Category, Question, right, w1, w2, w3
                category = vals[0];
                qText = vals[1];
                right = vals[2];
                w1 = vals[3];
                w2 = vals[4];
                w3 = vals[5];
            } else {
                // No Category: Question, right, w1, w2, w3
                qText = vals[0];
                right = vals[1];
                w1 = vals[2];
                w2 = vals[3];
                w3 = vals[4];
            }

            rows.push({
                Category: category,
                Question: qText,
                Option0: right,
                Option1: w1,
                Option2: w2,
                Option3: w3,
                CorrectIndex: 0
            });
        })
        .on('end', () => {
            if (rows.length > 0) {
                const insertMany = db.transaction((rowsData) => {
                    for (const row of rowsData) {
                        insert.run(row);
                    }
                });
                insertMany(rows);
                console.log(`Loaded ${rows.length} questions into database.`);
            }
            callback();
        });
}

// --- Query Functions ---

function getRandomCategories(num, usedCategoriesArray = [], activeCategoriesArray = []) {
    // If we have categories to exclude, dynamically build the ? parameters
    const usedParams = usedCategoriesArray.map(() => '?').join(',');
    const activeParams = activeCategoriesArray.map(() => '?').join(',');

    let query = `
        SELECT category FROM questions 
        WHERE id NOT IN (SELECT question_id FROM asked_questions)
    `;

    if (usedCategoriesArray.length > 0) {
        query += ` AND category NOT IN (${usedParams}) `;
    }

    if (activeCategoriesArray.length > 0) {
        query += ` AND category IN (${activeParams}) `;
    }

    query += `
        GROUP BY category 
        HAVING COUNT(id) >= 3 
        ORDER BY RANDOM() LIMIT ?
    `;

    const bindParams = [...usedCategoriesArray, ...activeCategoriesArray, num];
    const rows = db.prepare(query).all(...bindParams);
    return rows.map(r => r.category);
}

function getQuestion(category) {
    const row = db.prepare(`
        SELECT * FROM questions 
        WHERE category = ? 
        AND id NOT IN (SELECT question_id FROM asked_questions)
        ORDER BY RANDOM() LIMIT 1
    `).get(category);
    return row;
}

function getInventoryHealth() {
    const rows = db.prepare(`
        SELECT category, COUNT(id) as available_count 
        FROM questions 
        WHERE id NOT IN (SELECT question_id FROM asked_questions) 
        GROUP BY category
    `).all();
    return rows;
}

// --- Transaction / Recovery Functions ---

const saveRoundEndTx = db.transaction((playersScoreUpdates, askedQuestionId, meta) => {
    // 1. Update Scores
    const updateScore = db.prepare('UPDATE players SET score = ? WHERE id = ?');
    for (const p of playersScoreUpdates) {
        updateScore.run(p.score, p.id);
    }

    // 2. Mark question as asked
    if (askedQuestionId) {
        db.prepare('INSERT INTO asked_questions (question_id) VALUES (?)').run(askedQuestionId);
    }

    // 3. Update game_meta
    db.prepare(`
        INSERT OR REPLACE INTO game_meta (id, current_round, active_player_turn, current_category, current_question_in_round, number_of_players, status, used_categories) 
        VALUES (1, @round, @turn, @category, @questionInRound, @numPlayers, @status, @usedCategories)
    `).run({
        round: meta.currentRound,
        turn: meta.activePlayerTurn,
        category: meta.currentCategory,
        questionInRound: meta.currentQuestionInRound,
        numPlayers: meta.numberOfPlayers,
        status: meta.status,
        usedCategories: JSON.stringify(meta.usedCategories || [])
    });
});

function saveRoundEnd(playersScoreUpdates, askedQuestionId, meta) {
    saveRoundEndTx(playersScoreUpdates, askedQuestionId, meta);
}

function updatePlayerScore(playerId, newScore) {
    db.prepare('UPDATE players SET score = ? WHERE id = ?').run(newScore, playerId);
}

function startNewGame(numPlayers) {
    // Soft Reset: Keep asked_questions, but clear scores and reset meta
    const tx = db.transaction(() => {
        db.prepare('UPDATE players SET score = 0').run();
        db.prepare(`
            INSERT OR REPLACE INTO game_meta (id, current_round, active_player_turn, current_category, current_question_in_round, number_of_players, status, used_categories) 
            VALUES (1, 1, 1, NULL, 0, ?, 'WAITING_FOR_PLAYERS', '[]')
        `).run(numPlayers);
    });
    tx();
}

function resetProgress(numPlayers) {
    // Hard Reset: Delete all asked_questions, then run Soft Reset logic
    const tx = db.transaction(() => {
        db.prepare('DELETE FROM asked_questions').run();
        db.prepare('UPDATE players SET score = 0').run();
        db.prepare(`
            INSERT OR REPLACE INTO game_meta (id, current_round, active_player_turn, current_category, current_question_in_round, number_of_players, status, used_categories) 
            VALUES (1, 1, 1, NULL, 0, ?, 'WAITING_FOR_PLAYERS', '[]')
        `).run(numPlayers);
    });
    tx();
}

function loadRecoveryData() {
    const meta = db.prepare('SELECT * FROM game_meta WHERE id = 1').get();
    const players = db.prepare('SELECT id, score FROM players').all();
    return { meta, players };
}

module.exports = {
    initDB,
    initPlayers,
    loadCSV,
    getRandomCategories,
    getQuestion,
    getInventoryHealth,
    saveRoundEnd,
    updatePlayerScore,
    startNewGame,
    resetProgress,
    loadRecoveryData,
    db
};
