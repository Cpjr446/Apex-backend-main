import { Game } from "../config/Game.js";
import { Question } from "../config/Question.js";
import { UserStats } from "../config/UserStats.js";
import { getQuestionTimeLimit } from "../utils/gameRules.js";
import mongoose from "mongoose";

/**
 * Handle Answer Submission
 */
export const handleSubmitAnswer = async (io, socket, data) => {
    const { gameId, questionId, answer } = data; // Ignore client's timeTaken
    const userId = getUserIdFromSocket(socket);

    if (!userId) return;

    try {
        const gameRead = await Game.findById(gameId).select("status currentRoundStartTime players questions topic category");
        if (!gameRead || gameRead.status !== "IN_PROGRESS") {
            return socket.emit("error", { message: "Game not active" });
        }

        const question = await Question.findById(questionId);
        if (!question) {
            return socket.emit("error", { message: "Question not found" });
        }

        const now = new Date();
        const startTime = gameRead.currentRoundStartTime || now; // Fallback
        const serverTimeTakenRaw = (now - startTime) / 1000; // seconds
        const timeLimit = getQuestionTimeLimit(question.difficulty);

        // Clamp timeTaken (can't be negative, max at limit + buffer)
        const timeTaken = Math.min(Math.max(0, serverTimeTakenRaw), timeLimit);

        await processAnswerSubmission(io, gameId, userId, questionId, answer, timeTaken, socket);
    } catch (error) {
        console.error("Submit Answer Error:", error);
        socket.emit("error", { message: "Server error: " + error.message });
    }
};

export const processAnswerSubmission = async (io, gameId, userId, questionId, answer, timeTaken, socketToNotify = null) => {
    try {
        const question = await Question.findById(questionId);
        if (!question) {
            if (socketToNotify) socketToNotify.emit("error", { message: "Question not found" });
            return;
        }

        const timeLimit = getQuestionTimeLimit(question.difficulty);

        // 1. Check Answer Validity
        let isCorrect = false;
        if (question.type === "MULTIPLE_CHOICE") {
            const correctOption = question.options.find(o => o.isCorrect);
            if (correctOption) {
                isCorrect = (correctOption.text || "").trim() === (answer || "").trim();
            }
        } else {
            isCorrect = question.correctAnswer === answer;
        }

        // 2. Calculate Points
        let points = 0;
        if (isCorrect) {
            const bonus = Math.max(0, ((timeLimit - timeTaken) / timeLimit) * 20);
            points = 100 + Math.round(bonus);
        } else {
            points = -50;
        }

        const now = new Date();
        console.log(`[Submit] User/Bot: ${userId}, Q: ${questionId}, Valid: ${isCorrect}, Time: ${timeTaken}s, Pts: ${points}`);

        // 3. ATOMIC UPDATE
        const updatedGame = await Game.findOneAndUpdate(
            {
                _id: new mongoose.Types.ObjectId(gameId),
                players: {
                    $elemMatch: {
                        userId: new mongoose.Types.ObjectId(userId),
                        "answers.questionId": { $ne: new mongoose.Types.ObjectId(questionId) }
                    }
                }
            },
            {
                $inc: { "players.$.score": points },
                $push: {
                    "players.$.answers": {
                        questionId,
                        answer,
                        isCorrect,
                        timeTaken,
                        points,
                        submittedAt: now
                    }
                }
            },
            { new: true }
        );

        if (!updatedGame) {
            // Already answered or error
            if (socketToNotify) {
                const freshGame = await Game.findById(gameId);
                const player = freshGame.players.find(p => p.userId.toString() === userId);
                const existingAnswer = player.answers.find(a => a.questionId.toString() === questionId);

                if (existingAnswer) {
                    socketToNotify.emit("answer_result", {
                        questionId,
                        isCorrect: existingAnswer.isCorrect,
                        points: existingAnswer.points,
                        newScore: player.score
                    });
                } else {
                    socketToNotify.emit("error", { message: "Update failed (Game not active or Player missing)" });
                }
            }
            return;
        }

        // Emit result to socket if user is connected
        if (socketToNotify) {
            const player = updatedGame.players.find(p => p.userId.toString() === userId);
            socketToNotify.emit("answer_result", {
                questionId,
                isCorrect,
                points,
                newScore: player.score
            });
        }

        // 4. Check Round Completion
        const allPlayersAnsweredCurrent = updatedGame.players.every(p =>
            p.answers.some(a => a.questionId.toString() === questionId)
        );

        if (!allPlayersAnsweredCurrent) {
            if (socketToNotify) {
                socketToNotify.emit("waiting_for_opponent", { message: "Waiting for opponent..." });
            }
            const opponent = updatedGame.players.find(p => p.userId.toString() !== userId);
            if (opponent && opponent.socketId) {
                io.to(opponent.socketId).emit("opponent_answered", { userId });
            }
            return;
        }

        // --- ROUND COMPLETE ---
        const roundResults = updatedGame.players.map(p => {
            const ans = p.answers.find(a => a.questionId.toString() === questionId);
            return {
                userId: p.userId,
                answer: ans.answer,
                isCorrect: ans.isCorrect,
                points: ans.points,
                newScore: p.score,
                timeTaken: ans.timeTaken
            };
        });

        let correctAnswerText = question.correctAnswer;
        if (question.type === "MULTIPLE_CHOICE") {
            const correctOpt = question.options.find(o => o.isCorrect);
            if (correctOpt) correctAnswerText = correctOpt.text;
        }

        // Emit Round Over
        io.to(gameId).emit("round_over", {
            questionId,
            correctAnswer: correctAnswerText,
            results: roundResults,
            nextRoundStartTime: new Date(Date.now() + 5000)
        });

        const totalQuestions = updatedGame.questions.length;
        const p1Answers = updatedGame.players[0].answers.length;

        if (p1Answers >= totalQuestions) {
            console.log("Game Finishing...");
            await checkGameFinished(io, updatedGame);
        } else {
            const nextRoundIndex = p1Answers;
            await Game.findByIdAndUpdate(gameId, {
                currentRoundStartTime: new Date(Date.now() + 5000)
            });

            // If it is a BOT game, schedule the bot's next answer immediately (the scheduling helper handles delays dynamically)
            if (updatedGame.type === "BOT") {
                const botPlayer = updatedGame.players.find(p => p.userId.toString() === "000000000000000000000000");
                if (botPlayer) {
                    scheduleBotAnswer(io, gameId, nextRoundIndex);
                }
            }
        }
    } catch (err) {
        console.error("processAnswerSubmission Error:", err);
        if (socketToNotify) {
            socketToNotify.emit("error", { message: "Server error: " + err.message });
        }
    }
};

/**
 * Check if game should finish
 */
/**
 * Check if game should finish
 */
async function checkGameFinished(io, game) {
    // We already have the 'game' object from the previous call, but to be SAFE against race conditions
    // we should re-fetch or rely on the fact that we just did an atomic update.
    // However, for setting STATUS to FINISHED, we should simply use atomic update again to ensure we don't overwrite others.

    // Instead of reading, modifying, and saving, we will:
    // 1. Fetch latest state (or rely on passed 'game' if we trust it's recent enough)
    // 2. Perform atomic set if not already finished.

    // Let's rely on the passed 'game' which came from findOneAndUpdate, so it is latest.
    const p1 = game.players[0];
    const p2 = game.players[1];

    const p1Done = p1.answers.length === game.questions.length;
    const p2Done = p2.answers.length === game.questions.length;

    if (p1Done && p2Done && game.status !== "FINISHED") {

        // Determine Winner Logic (Same as before)
        if (p1.score > p2.score) {
            p1.result = "win";
            p2.result = "loss";
        } else if (p2.score > p1.score) {
            p2.result = "win";
            p1.result = "loss";
        } else {
            p1.result = "draw";
            p2.result = "draw";
        }

        // Calc Rating Changes
        const isBotGame = game.type === "BOT";
        let p1Stats = null, p2Stats = null;

        if (!isBotGame) {
            p1Stats = await UserStats.findOne({ userId: p1.userId });
            p2Stats = await UserStats.findOne({ userId: p2.userId });
        } else {
            const humanPlayer = p1.userId.toString() !== "000000000000000000000000" ? p1 : p2;
            p1Stats = await UserStats.findOne({ userId: humanPlayer.userId });
        }

        // Defaults
        let p1OverallChange = 0, p2OverallChange = 0;
        let p1TopicChange = 0, p2TopicChange = 0;
        let p1NewRating = 1000, p2NewRating = 1000;

        if (isBotGame) {
            const humanPlayer = p1.userId.toString() !== "000000000000000000000000" ? p1 : p2;
            const botPlayer = p1.userId.toString() === "000000000000000000000000" ? p1 : p2;
            const botRating = botPlayer.newRating || 1200;

            if (p1Stats) {
                const overallElo = calculateElo(
                    p1Stats.overall.rating,
                    botRating,
                    humanPlayer.result,
                    p1Stats.overall.gamesPlayed,
                    0
                );
                const humanOverallChange = overallElo.p1Change;
                const humanNewRating = p1Stats.overall.rating + humanOverallChange;

                let humanTopicChange = humanOverallChange;
                if (game.topic && game.topic !== "RANDOM") {
                    const p1TopicRating = p1Stats.topics[game.topic]?.rating || 1000;
                    const topicElo = calculateElo(
                        p1TopicRating,
                        botRating,
                        humanPlayer.result,
                        p1Stats.overall.gamesPlayed,
                        0
                    );
                    humanTopicChange = topicElo.p1Change;
                }

                await updateUserStats(p1Stats, humanPlayer.result, humanOverallChange, humanTopicChange, game.topic);

                // Map back to indexes
                if (p1.userId.toString() !== "000000000000000000000000") {
                    p1OverallChange = humanOverallChange;
                    p1NewRating = humanNewRating;
                    p2OverallChange = 0;
                    p2NewRating = botRating;
                } else {
                    p2OverallChange = humanOverallChange;
                    p2NewRating = humanNewRating;
                    p1OverallChange = 0;
                    p1NewRating = botRating;
                }
            } else {
                p1NewRating = 1000;
                p2NewRating = botRating;
            }
        } else {
            // PvP Game
            if (p1Stats && p2Stats) {
                // Calculate overall Elo changes using overall ratings
                const overallElo = calculateElo(
                    p1Stats.overall.rating,
                    p2Stats.overall.rating,
                    p1.result,
                    p1Stats.overall.gamesPlayed,
                    p2Stats.overall.gamesPlayed
                );
                p1OverallChange = overallElo.p1Change;
                p2OverallChange = overallElo.p2Change;

                p1NewRating = p1Stats.overall.rating + p1OverallChange;
                p2NewRating = p2Stats.overall.rating + p2OverallChange;

                // Calculate topic-specific Elo changes using topic ratings if not RANDOM
                if (game.topic && game.topic !== "RANDOM") {
                    const p1TopicRating = p1Stats.topics[game.topic]?.rating || 1000;
                    const p2TopicRating = p2Stats.topics[game.topic]?.rating || 1000;

                    const topicElo = calculateElo(
                        p1TopicRating,
                        p2TopicRating,
                        p1.result,
                        p1Stats.overall.gamesPlayed,
                        p2Stats.overall.gamesPlayed
                    );
                    p1TopicChange = topicElo.p1Change;
                    p2TopicChange = topicElo.p2Change;
                } else {
                    p1TopicChange = p1OverallChange;
                    p2TopicChange = p2OverallChange;
                }

                // Update DB stats
                await updateUserStats(p1Stats, p1.result, p1OverallChange, p1TopicChange, game.topic);
                await updateUserStats(p2Stats, p2.result, p2OverallChange, p2TopicChange, game.topic);
            }
        }

        // Atomic Update of Game Result
        // We construct the update object dynamically
        // Note: mongoose maps might be tricky, but players array is fixed index.
        const finalizedGame = await Game.findByIdAndUpdate(
            game._id,
            {
                $set: {
                    status: "FINISHED",
                    endTime: new Date(),
                    "players.0.result": p1.result,
                    "players.0.ratingChange": p1OverallChange,
                    "players.0.newRating": p1NewRating,
                    "players.1.result": p2.result,
                    "players.1.ratingChange": p2OverallChange,
                    "players.1.newRating": p2NewRating
                }
            },
            { new: true }
        );

        io.to(game._id.toString()).emit("game_over", {
            gameId: game._id.toString(),
            winnerId: p1.result === "win" ? p1.userId : (p2.result === "win" ? p2.userId : null),
            results: {
                [p1.userId]: { score: p1.score, result: p1.result },
                [p2.userId]: { score: p2.score, result: p2.result }
            }
        });

        console.log(`Game Finished: ${game._id}`);
    }
}

/**
 * Handle Game Sync (Reconnection/Refresh)
 */
export const handleGameSync = async (io, socket, data) => {
    const { gameId } = data;
    const userId = getUserIdFromSocket(socket);

    if (!userId || !gameId) return;

    try {
        const game = await Game.findById(gameId)
            .populate("players.userId", "name avatar")
            .populate({
                path: "questions.questionId",
                select: "description options type difficulty timeLimit"
            });

        if (!game || game.status !== "IN_PROGRESS") {
            return socket.emit("error", { message: "Game not found or finished" });
        }

        const player = game.players.find(p => p.userId._id.toString() === userId);
        if (!player) return;

        // Re-join the socket room
        socket.join(gameId);

        // Determine sync state
        const currentIndex = player.answers.length;
        // Check if finished
        if (currentIndex >= game.questions.length) {
            return; // Or emit game over state if needed
        }

        // Send Sync Event
        socket.emit("game_sync", {
            gameId: game._id,
            status: game.status,
            currentQuestionIndex: currentIndex,
            currentRoundStartTime: game.currentRoundStartTime,
            players: game.players.map(p => ({
                userId: p.userId._id,
                name: p.userId.name,
                avatar: p.userId.avatar,
                score: p.score
            })),
            // Send questions minimal info if needed, or rely on client having them
            // Client usually fetches game details on load, so we just need to set the index and time.
            questions: game.questions // Pass full questions including timeLimit overrides
        });

        console.log(`Synced User ${userId} to Game ${gameId} at Index ${currentIndex}`);

    } catch (error) {
        console.error("Game Sync Error:", error);
    }
};

// Helper to extract user ID from socket (needs middleware/tracking)
function getUserIdFromSocket(socket) {
    // Ideally socket.handshake.auth.token -> decode -> userId
    // Or we stored it in socket object during connection/join
    return socket.userId; // We need to set this!
}

// Elo Helper
export function calculateElo(rating1, rating2, result1, gamesPlayed1 = 0, gamesPlayed2 = 0) {
    const getKFactor = (rating, gamesPlayed) => {
        if (gamesPlayed < 20) return 40; // placement matches
        if (rating > 2200) return 16;    // master/high tier
        return 24;                       // standard tier
    };

    const k1 = getKFactor(rating1, gamesPlayed1);
    const k2 = getKFactor(rating2, gamesPlayed2);

    const expected1 = 1 / (1 + Math.pow(10, (rating2 - rating1) / 400));
    const expected2 = 1 - expected1;

    let actual1 = 0.5; // Draw
    if (result1 === "win") actual1 = 1;
    else if (result1 === "loss") actual1 = 0;

    const actual2 = 1 - actual1;

    const change1 = Math.round(k1 * (actual1 - expected1));
    const change2 = Math.round(k2 * (actual2 - expected2));

    return {
        p1Change: change1,
        p2Change: change2
    };
}

// Stats Update Helper
// Export for use in matchmaking forfeit logic
export async function updateUserStats(stats, result, overallChange, topicChange, topic) {
    stats.overall.gamesPlayed += 1;
    stats.overall.rating += overallChange;

    if (result === "win") {
        stats.overall.wins += 1;
        stats.overall.currentStreak += 1;
        if (stats.overall.currentStreak > stats.overall.highestStreak) {
            stats.overall.highestStreak = stats.overall.currentStreak;
        }
    } else if (result === "loss") {
        stats.overall.losses += 1;
        stats.overall.currentStreak = 0;
    }

    // Topic Stats (Handle RANDOM fallback to DSA)
    const actualTopic = topic === "RANDOM" ? "DSA" : topic;
    if (actualTopic && stats.topics && stats.topics[actualTopic]) {
        stats.topics[actualTopic].rating = (stats.topics[actualTopic].rating || 1000) + topicChange;
    }

    await stats.save();
}

export const scheduleBotAnswer = async (io, gameId, roundIndex) => {
    try {
        const game = await Game.findById(gameId);
        if (!game || game.status !== "IN_PROGRESS" || game.type !== "BOT") return;

        const botPlayer = game.players.find(p => p.userId.toString() === "000000000000000000000000");
        if (!botPlayer) return;

        // Ensure we haven't already answered this round
        const questionInfo = game.questions[roundIndex];
        if (!questionInfo) return;

        const questionId = questionInfo.questionId;
        const hasAlreadyAnswered = botPlayer.answers.some(a => a.questionId.toString() === questionId.toString());
        if (hasAlreadyAnswered) return;

        const question = await Question.findById(questionId);
        if (!question) return;

        // Bot rating is stored in newRating
        const botRating = botPlayer.newRating || 1200;

        // Map question difficulty to a rating
        const diffMap = { EASY: 800, MEDIUM: 1200, HARD: 1600 };
        const qRating = diffMap[question.difficulty.toUpperCase()] || 1200;

        // Calculate probability of correct answer using Elo formula
        const expProb = 1 / (1 + Math.pow(10, (qRating - botRating) / 400));
        const isCorrect = Math.random() < expProb;

        // Select simulated answer
        let selectedAnswer = "";
        if (question.type === "MULTIPLE_CHOICE") {
            const correctOpt = question.options.find(o => o.isCorrect);
            const incorrectOpts = question.options.filter(o => !o.isCorrect);

            if (isCorrect && correctOpt) {
                selectedAnswer = correctOpt.text;
            } else if (incorrectOpts.length > 0) {
                selectedAnswer = incorrectOpts[Math.floor(Math.random() * incorrectOpts.length)].text;
            } else {
                selectedAnswer = correctOpt ? correctOpt.text : "";
            }
        } else {
            selectedAnswer = isCorrect ? question.correctAnswer : "incorrect_stub_answer";
        }

        // Determine bot response time (higher rating -> faster answers)
        const timeLimit = getQuestionTimeLimit(question.difficulty);
        let minTime = 3;
        let maxTime = timeLimit - 2;

        if (botRating >= 1600) {
            minTime = 2;
            maxTime = Math.min(8, timeLimit - 2);
        } else if (botRating <= 800) {
            minTime = 8;
            maxTime = timeLimit;
        }

        const timeTaken = Math.min(Math.max(1, minTime + Math.random() * (maxTime - minTime)), timeLimit);
        
        const now = Date.now();
        const startTime = game.currentRoundStartTime ? new Date(game.currentRoundStartTime).getTime() : now;
        const botAnswerTime = startTime + (timeTaken * 1000);
        const delayMs = Math.max(50, botAnswerTime - now);

        console.log(`[Bot Schedule] Bot (Rating: ${botRating}) will answer Q: ${questionId} in ${(delayMs / 1000).toFixed(1)}s (isCorrect: ${isCorrect})`);

        setTimeout(async () => {
            try {
                // Double check game state in timeout before submitting
                const activeGame = await Game.findById(gameId);
                if (!activeGame || activeGame.status !== "IN_PROGRESS") return;

                await processAnswerSubmission(io, gameId, "000000000000000000000000", questionId.toString(), selectedAnswer, timeTaken);
            } catch (err) {
                console.error("Error submitting simulated bot answer:", err);
            }
        }, delayMs);

    } catch (err) {
        console.error("Error in scheduleBotAnswer:", err);
    }
};
