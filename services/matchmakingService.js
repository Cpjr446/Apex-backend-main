import { Game } from "../config/Game.js";
import { Question } from "../config/Question.js";
import { UserStats } from "../config/UserStats.js";
import crypto from "crypto";

import { connectedUsers } from "./socketService.js";
import { getQuestionTimeLimit } from "../utils/gameRules.js";
import { calculateElo, updateUserStats, scheduleBotAnswer } from "./gameLogicService.js";

// In-memory queue: { userId, socketId, rating, topic, joinedAt }
const publicQueue = [];

/**
 * Handle Disconnect
 */
export const handleDisconnect = async (socket) => {
    // Remove from public queue if exists
    const index = publicQueue.findIndex(p => p.socketId === socket.id);
    if (index !== -1) {
        console.log(`Removed user ${publicQueue[index].userId} from queue (disconnect)`);
        publicQueue.splice(index, 1);
    }

    try {
        // Cancel any WAITING private rooms created by this user
        const result = await Game.updateMany(
            { 
                "players.userId": socket.userId, 
                status: "WAITING", 
                type: "PRIVATE" 
            },
            { 
                $set: { 
                    status: "ABORTED", 
                    abortReason: "Creator disconnected" 
                } 
            }
        );
        if (result.modifiedCount > 0) {
            console.log(`Aborted ${result.modifiedCount} waiting private rooms for disconnected user ${socket.userId}`);
        }
    } catch (err) {
        console.error("Error cleaning up waiting games on disconnect:", err);
    }
};

/**
 * Helper: Remove user from queue by userId
 */
const removeFromQueue = (userId) => {
    const index = publicQueue.findIndex(p => p.userId === userId);
    if (index !== -1) {
        console.log(`Removing user ${userId} from queue (cleanup)`);
        publicQueue.splice(index, 1);
        return true;
    }
    return false;
};

/**
 * Helper: Abort any active games for a user
 */
const abortActiveGames = async (io, userId) => {
    try {
        // Find all IN_PROGRESS games where this user is a player
        const activeGames = await Game.find({
            "players.userId": userId,
            status: "IN_PROGRESS"
        });

        for (const game of activeGames) {
            console.log(`⚠️ FORFEIT: Player ${userId} abandoned game ${game._id}`);

            // FORFEIT PENALTY SYSTEM
            const abandoner = game.players.find(p => p.userId.toString() === userId);
            const opponent = game.players.find(p => p.userId.toString() !== userId);

            if (abandoner && opponent) {
                abandoner.result = "loss";
                opponent.result = "win";

                const abandonerStats = await UserStats.findOne({ userId: abandoner.userId });
                const opponentStats = await UserStats.findOne({ userId: opponent.userId });

                let abandonerOverallChange = -30; // Harsh penalty
                let opponentOverallChange = 20;   // Reward
                let abandonerTopicChange = -30;
                let opponentTopicChange = 20;

                if (abandonerStats && opponentStats) {
                    const overallElo = calculateElo(
                        abandonerStats.overall.rating,
                        opponentStats.overall.rating,
                        "loss",
                        abandonerStats.overall.gamesPlayed,
                        opponentStats.overall.gamesPlayed
                    );
                    abandonerOverallChange = Math.min(overallElo.p1Change, -15);
                    opponentOverallChange = Math.max(overallElo.p2Change, 10);

                    abandonerTopicChange = abandonerOverallChange;
                    opponentTopicChange = opponentOverallChange;

                    if (game.topic && game.topic !== "RANDOM") {
                        const abandonerTopicRating = abandonerStats.topics[game.topic]?.rating || 1000;
                        const opponentTopicRating = opponentStats.topics[game.topic]?.rating || 1000;

                        const topicElo = calculateElo(
                            abandonerTopicRating,
                            opponentTopicRating,
                            "loss",
                            abandonerStats.overall.gamesPlayed,
                            opponentStats.overall.gamesPlayed
                        );
                        abandonerTopicChange = Math.min(topicElo.p1Change, -15);
                        opponentTopicChange = Math.max(topicElo.p2Change, 10);
                    }

                    await updateUserStats(abandonerStats, "loss", abandonerOverallChange, abandonerTopicChange, game.topic);
                    await updateUserStats(opponentStats, "win", opponentOverallChange, opponentTopicChange, game.topic);
                }

                abandoner.ratingChange = abandonerOverallChange;
                abandoner.newRating = (abandonerStats?.overall?.rating || 1000) + abandonerOverallChange;
                opponent.ratingChange = opponentOverallChange;
                opponent.newRating = (opponentStats?.overall?.rating || 1000) + opponentOverallChange;
            }

            // Update game status
            game.status = "ABORTED";
            game.abortReason = `Forfeited by ${userId}`;
            game.endTime = new Date();
            await game.save();

            // CRITICAL FIX: Remove ALL players from this aborted game from the queue
            // This prevents them from immediately rematching each other
            game.players.forEach(player => {
                const playerId = player.userId.toString();
                removeFromQueue(playerId);
                console.log(`Removed player ${playerId} from queue (game aborted)`);
            });

            // Notify all players in the game room
            io.to(game._id.toString()).emit("game_aborted", {
                message: opponent ? "🎉 Opponent forfeited! You win!" : "Game aborted",
                gameId: game._id.toString()
            });

            // Remove players from socket room
            const sockets = await io.in(game._id.toString()).fetchSockets();
            sockets.forEach(s => s.leave(game._id.toString()));
        }

        return activeGames.length;
    } catch (error) {
        console.error("Error aborting active games:", error);
        return 0;
    }
};

/**
 * Join the public matchmaking queue
 */
export const handleJoinQueue = async (io, socket, data) => {
    const { userId, topic, category = "CS" } = data; // client-supplied rating is ignored for security

    // Abort any active games before joining queue
    await abortActiveGames(io, userId);

    // Check if I am already in queue (by userId) and update socketId if so
    const existingIndex = publicQueue.findIndex(p => p.userId === userId);
    if (existingIndex !== -1) {
        publicQueue.splice(existingIndex, 1); // Remove old entry
    }

    // Securely retrieve player rating from database
    let secureRating = 1000;
    try {
        const stats = await UserStats.findOne({ userId });
        if (stats) {
            if (topic && topic !== "RANDOM") {
                secureRating = stats.topics[topic]?.rating ?? stats.overall.rating ?? 1000;
            } else {
                secureRating = stats.overall.rating ?? 1000;
            }
        }
    } catch (err) {
        console.error(`Error retrieving user rating for ${userId}:`, err);
    }

    console.log(`User ${userId} (Rating: ${secureRating}) joined queue for ${topic} (${category})`);

    // Add to queue. The background matchmaking ticker will handle finding a match.
    publicQueue.push({
        userId,
        socketId: socket.id,
        rating: secureRating,
        topic,
        category,
        joinedAt: Date.now()
    });

    socket.emit("queue_joined", { message: "Waiting for opponent..." });
};

/**
 * Create a private game room
 */
export const handleCreatePrivate = async (io, socket, data) => {
    const { userId, topic } = data;

    // Abort any active games before creating new one
    await abortActiveGames(io, userId);

    const code = crypto.randomBytes(3).toString("hex").toUpperCase(); // 6 chars

    try {
        const game = await Game.create({
            type: "PRIVATE",
            status: "WAITING",
            code: code,
            players: [{ userId: userId, socketId: socket.id }],
            topic: topic || "DSA",
            category: data.category || "CS",
        });

        socket.join(game._id.toString());
        socket.emit("private_created", { gameId: game._id.toString(), code: game.code });
        console.log(`Private game created: ${code}`);
    } catch (error) {
        console.error("Create Private Error:", error);
        socket.emit("error", { message: "Failed to create room" });
    }
};

/**
 * Join a private game room
 */
/**
 * Join a private game room
 */
export const handleJoinPrivate = async (io, socket, data) => {
    const { userId, code } = data;

    // Abort any active games before joining private game
    await abortActiveGames(io, userId);

    try {
        const game = await Game.findOne({ code: code, status: "WAITING" });

        if (!game) {
            return socket.emit("error", { message: "Invalid or expired code" });
        }

        // Check if already joined
        if (game.players.some(p => p.userId.toString() === userId)) {
            return socket.emit("error", { message: "You are already in this game" });
        }

        // Start Game!

        // 1. Get Creator Info
        const creatorPlayer = game.players[0]; // Assuming creator is first
        const creatorUserId = creatorPlayer.userId.toString();

        // 2. Check if Creator is still online
        const creatorSocketId = connectedUsers.get(creatorUserId);

        if (!creatorSocketId) {
            // Creator disconnected? 
            // We could either error out, or allow join and wait for creator to reconnect?
            // For now, let's allow join but maybe warn or just proceed. 
            // If we proceed, creator needs to handle reconnection flow on dashboard.
            // Updating socketId just in case they reconnected with new socket
        } else {
            // Update Creator Socket ID in DB (or just use it for emission)
            // Ideally we update the DB record too so we have fresh socketId
            creatorPlayer.socketId = creatorSocketId;
        }

        // Add joining player
        game.players.push({ userId, socketId: socket.id });
        game.status = "IN_PROGRESS"; // Auto-start
        game.startTime = new Date();

        // Select Questions
        const questions = await selectQuestions(game.topic, game.category);
        if (questions.length === 0) {
            return socket.emit("error", { message: "Failed to load questions for this game topic." });
        }
        game.questions = questions.map(q => ({
            questionId: q._id,
            timeLimit: getQuestionTimeLimit(q.difficulty) || 30
        }));
        game.currentRoundStartTime = new Date();

        await game.save();

        const gameId = game._id.toString();

        // Make sure both players are joined to the room
        socket.join(gameId); // Joiner

        if (creatorSocketId) {
            const creatorSocket = io.sockets.sockets.get(creatorSocketId);
            if (creatorSocket) {
                creatorSocket.join(gameId);
            }
        }

        // Emit Game Start
        io.to(gameId).emit("game_started", {
            gameId: gameId,
            players: game.players,
            questions: questions.map(q => ({
                _id: q._id,
                title: q.title,
                description: q.description,
                options: q.options.map(o => ({ text: o.text })),
                type: q.type,
                timeLimit: getQuestionTimeLimit(q.difficulty) || 30
            })),
            startTime: game.startTime,
            currentRoundStartTime: game.currentRoundStartTime
        });

    } catch (error) {
        console.error("Join Private Error:", error);
        socket.emit("error", { message: "Failed to join room" });
    }
};

/**
 * Leave the public matchmaking queue
 */
export const handleLeaveQueue = (io, socket, data) => {
    const { userId } = data;
    const removed = removeFromQueue(userId);
    if (removed) {
        socket.emit("queue_left", { message: "Left matchmaking queue" });
        console.log(`User ${userId} left the matchmaking queue`);
    } else {
        socket.emit("error", { message: "You were not in the matchmaking queue" });
    }
};

/**
 * Cancel a waiting private room
 */
export const handleCancelPrivate = async (io, socket, data) => {
    const { userId } = data;
    try {
        // Find the WAITING private game created by this user
        const game = await Game.findOne({
            "players.userId": userId,
            status: "WAITING",
            type: "PRIVATE"
        });

        if (game) {
            game.status = "ABORTED";
            game.abortReason = "Cancelled by creator";
            await game.save();

            socket.leave(game._id.toString());
            socket.emit("private_cancelled", { message: "Private room cancelled" });
            console.log(`Private room ${game.code} cancelled by user ${userId}`);
        } else {
            socket.emit("error", { message: "No active private room found to cancel" });
        }
    } catch (error) {
        console.error("Cancel Private Error:", error);
        socket.emit("error", { message: "Failed to cancel private room" });
    }
};

// Helper: Create Game Session
async function createGameSession(io, players, topic, category) {
    try {
        // Safety: Remove both players from queue (in case of race conditions or stale entries)
        players.forEach(p => removeFromQueue(p.userId));

        // 1. Select Questions
        const questions = await selectQuestions(topic, category);
        if (questions.length === 0) {
            console.error(`Error: No questions found for topic ${topic}, category ${category}. Matchmaking session aborted.`);
            players.forEach(p => {
                const s = io.sockets.sockets.get(p.socketId);
                if (s) {
                    s.emit("error", { message: "Match aborted: No questions available." });
                }
            });
            return;
        }

        // 2. Create DB Record
        const game = await Game.create({
            type: "PUBLIC",
            status: "IN_PROGRESS",
            players: players.map(p => ({ userId: p.userId, socketId: p.socketId })),
            topic: topic,
            category: category || "CS",
            questions: questions.map(q => ({
                questionId: q._id,
                timeLimit: getQuestionTimeLimit(q.difficulty) || 30
            })),
            startTime: new Date(),
            currentRoundStartTime: new Date()
        });

        const gameId = game._id.toString();

        // 3. Notify Players
        players.forEach(p => {
            const s = io.sockets.sockets.get(p.socketId);
            if (s) {
                s.join(gameId);
                s.emit("match_found", { gameId }); // Just notify match found first
            }
        });

        // 4. Emit Game Start Payload
        io.to(gameId).emit("game_started", {
            gameId: gameId,
            players: game.players, // Should populate names? Frontend might need IDs only or fetch profile
            questions: questions.map(q => ({
                _id: q._id,
                title: q.title,
                description: q.description,
                options: q.options.map(o => ({ text: o.text })), // No isCorrect
                type: q.type,
                timeLimit: getQuestionTimeLimit(q.difficulty) || 30
            })),
            startTime: game.startTime,
            currentRoundStartTime: game.currentRoundStartTime
        });

        console.log(`Game started: ${gameId}`);

    } catch (error) {
        console.error("Session Creation Error:", error);
    }
}

// Helper: Select Questions
async function selectQuestions(topic, category) {
    console.log(`DEBUG: selectQuestions called with topic=${topic}, category=${category}`);
    const matchStage = { isActive: true };
    if (category) matchStage.category = category;
    if (topic && topic !== "RANDOM") {
        matchStage.topic = topic;
    }

    console.log("DEBUG: matchStage:", matchStage);

    let questions = await Question.aggregate([
        { $match: matchStage },
        { $sample: { size: 7 } } // 7 questions per match
    ]);

    // Fallback if no questions found for the requested topic/category
    if (questions.length === 0) {
        console.warn(`⚠️ No questions found for matchStage: ${JSON.stringify(matchStage)}. Falling back to Category: CS, Topic: DSA.`);
        const fallbackStage = { isActive: true, category: "CS", topic: "DSA" };
        questions = await Question.aggregate([
            { $match: fallbackStage },
            { $sample: { size: 7 } }
        ]);

        // If fallback still empty, fetch any active questions
        if (questions.length === 0) {
            console.warn("⚠️ Fallback (DSA) still empty. Fetching any active questions in the database.");
            questions = await Question.aggregate([
                { $match: { isActive: true } },
                { $sample: { size: 7 } }
            ]);
        }
    }

    console.log(`DEBUG: Found ${questions.length} questions`);
    return questions;
}

// Start/Stop Matchmaking Ticker
let matchmakingInterval = null;

export const startMatchmakingTicker = (io) => {
    if (matchmakingInterval) {
        clearInterval(matchmakingInterval);
    }

    console.log("Matchmaking Ticker started.");
    matchmakingInterval = setInterval(() => {
        try {
            processQueue(io);
        } catch (error) {
            console.error("Error in matchmaking ticker:", error);
        }
    }, 2000);
};

export const stopMatchmakingTicker = () => {
    if (matchmakingInterval) {
        clearInterval(matchmakingInterval);
        matchmakingInterval = null;
        console.log("Matchmaking Ticker stopped.");
    }
};

// Periodic Matchmaking Processing
function processQueue(io) {
    if (publicQueue.length < 2) return;

    const now = Date.now();
    let i = 0;

    while (i < publicQueue.length) {
        const p1 = publicQueue[i];

        // Clean up disconnected player
        const p1Socket = connectedUsers.get(p1.userId);
        if (!p1Socket || p1Socket !== p1.socketId) {
            console.log(`Removing disconnected user ${p1.userId} from queue during matchmaking tick`);
            publicQueue.splice(i, 1);
            continue;
        }

        let matchedIndex = -1;
        let bestMatchScore = Infinity; // Find closest rating match

        const p1WaitTimeSec = (now - p1.joinedAt) / 1000;
        // Base difference: 100 points, expanding by 10 points/sec spent in queue
        const p1AllowedDiff = 100 + p1WaitTimeSec * 10;

        for (let j = i + 1; j < publicQueue.length; j++) {
            const p2 = publicQueue[j];

            // Clean up disconnected player during scan
            const p2Socket = connectedUsers.get(p2.userId);
            if (!p2Socket || p2Socket !== p2.socketId) {
                console.log(`Removing disconnected user ${p2.userId} from queue during matchmaking tick scan`);
                publicQueue.splice(j, 1);
                j--;
                continue;
            }

            // Same user check
            if (p1.userId === p2.userId) continue;

            // Category check
            if (p1.category !== p2.category) continue;

            // Topic compatibility check
            const isTopicCompatible = (p1.topic === p2.topic || p1.topic === "RANDOM" || p2.topic === "RANDOM");
            if (!isTopicCompatible) continue;

            // Rating window check
            const p2WaitTimeSec = (now - p2.joinedAt) / 1000;
            const p2AllowedDiff = 100 + p2WaitTimeSec * 10;

            const ratingDiff = Math.abs(p1.rating - p2.rating);

            if (ratingDiff <= p1AllowedDiff && ratingDiff <= p2AllowedDiff) {
                if (ratingDiff < bestMatchScore) {
                    bestMatchScore = ratingDiff;
                    matchedIndex = j;
                }
            }
        }

        if (matchedIndex !== -1) {
            // Match found!
            const [opponent] = publicQueue.splice(matchedIndex, 1);
            publicQueue.splice(i, 1); // remove p1

            // Determine final topic
            let finalTopic = p1.topic;
            if (p1.topic === "RANDOM" && opponent.topic !== "RANDOM") {
                finalTopic = opponent.topic;
            } else if (p1.topic !== "RANDOM" && opponent.topic === "RANDOM") {
                finalTopic = p1.topic;
            } else if (p1.topic === "RANDOM" && opponent.topic === "RANDOM") {
                const topics = ["DSA", "OOPS", "OS", "DBMS", "CN"];
                finalTopic = topics[Math.floor(Math.random() * topics.length)];
            }

            console.log(`🎯 Match found: User ${p1.userId} (Rating: ${p1.rating}) vs User ${opponent.userId} (Rating: ${opponent.rating}) on topic ${finalTopic}`);

            createGameSession(io, [
                { userId: p1.userId, socketId: p1.socketId },
                { userId: opponent.userId, socketId: opponent.socketId }
            ], finalTopic, p1.category);

            // Splice shifts array elements, so don't increment i
        } else {
            i++;
        }
    }
}

export const handleChallengeBot = async (io, socket, data) => {
    const { userId, topic, category = "CS", botRating = 1200 } = data;

    // Forfeit any active games before starting bot challenge
    await abortActiveGames(io, userId);

    try {
        // Resolve RANDOM topic
        let finalTopic = topic;
        if (topic === "RANDOM") {
            const topics = ["DSA", "OOPS", "OS", "DBMS", "CN"];
            finalTopic = topics[Math.floor(Math.random() * topics.length)];
        }

        // Select Questions
        const questions = await selectQuestions(finalTopic, category);
        if (questions.length === 0) {
            return socket.emit("error", { message: "Failed to start bot challenge: No questions available." });
        }

        // Create BOT Game
        const game = await Game.create({
            type: "BOT",
            status: "IN_PROGRESS",
            players: [
                { userId: userId, socketId: socket.id, score: 0 },
                { userId: "000000000000000000000000", socketId: null, score: 0, newRating: botRating }
            ],
            topic: finalTopic,
            category: category,
            questions: questions.map(q => ({
                questionId: q._id,
                timeLimit: getQuestionTimeLimit(q.difficulty) || 30
            })),
            startTime: new Date(),
            currentRoundStartTime: new Date()
        });

        const gameId = game._id.toString();

        // Join room and emit game_started
        socket.join(gameId);

        io.to(gameId).emit("game_started", {
            gameId: gameId,
            players: game.players,
            questions: questions.map(q => ({
                _id: q._id,
                title: q.title,
                description: q.description,
                options: q.options.map(o => ({ text: o.text })),
                type: q.type,
                timeLimit: getQuestionTimeLimit(q.difficulty) || 30
            })),
            startTime: game.startTime,
            currentRoundStartTime: game.currentRoundStartTime
        });

        console.log(`Bot game started: ${gameId} for User ${userId} against Bot (Rating: ${botRating}) on ${finalTopic}`);

        // Schedule Bot's Answer for Round 0 immediately
        scheduleBotAnswer(io, gameId, 0);

    } catch (error) {
        console.error("Challenge Bot Error:", error);
        socket.emit("error", { message: "Failed to start bot challenge" });
    }
};
