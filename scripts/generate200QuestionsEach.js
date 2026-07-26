import "dotenv/config";
import "../config/database.js";
import mongoose from "mongoose";
import { Question } from "../config/Question.js";
import { GoogleGenAI } from "@google/genai";

const apiKey = process.env.GEMINI_API_KEY;
if (!apiKey) {
    console.error("Error: GEMINI_API_KEY is not defined in .env");
    process.exit(1);
}

const ai = new GoogleGenAI({ apiKey });
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const TOPICS = ["DSA", "OOPS", "OS", "DBMS", "CN"];
const BATCH_SIZE = 25;

// Define batches per topic:
// 3 batches of EASY (75 questions)
// 3 batches of MEDIUM (75 questions)
// 2 batches of HARD (50 questions)
// Total = 200 questions per topic
const BATCHES = [
    { difficulty: "EASY", count: BATCH_SIZE },
    { difficulty: "EASY", count: BATCH_SIZE },
    { difficulty: "EASY", count: BATCH_SIZE },
    { difficulty: "MEDIUM", count: BATCH_SIZE },
    { difficulty: "MEDIUM", count: BATCH_SIZE },
    { difficulty: "MEDIUM", count: BATCH_SIZE },
    { difficulty: "HARD", count: BATCH_SIZE },
    { difficulty: "HARD", count: BATCH_SIZE }
];

async function generateBatchWithRetry(topic, difficulty, count, attempt = 1) {
    const prompt = `You are a computer science professor. Generate a list of exactly ${count} multiple choice questions.
Topic: ${topic}
Difficulty: ${difficulty}
Category: CS

Each question MUST follow this schema:
{
  "title": "Short descriptive title of the question",
  "description": "The actual question text",
  "difficulty": "${difficulty}",
  "topic": "${topic}",
  "category": "CS",
  "type": "MULTIPLE_CHOICE",
  "options": [
    { "text": "Option A text", "isCorrect": false },
    { "text": "Option B text", "isCorrect": true },
    { "text": "Option C text", "isCorrect": false },
    { "text": "Option D text", "isCorrect": false }
  ],
  "correctAnswer": "Option B text", // Must exactly match the text of the option where isCorrect is true
  "explanation": "Detailed explanation of why the correct answer is right and why other options are wrong",
  "timeLimit": ${difficulty === "EASY" ? 15 : difficulty === "MEDIUM" ? 20 : 25},
  "points": 100,
  "tags": ["tag1", "tag2"]
}

Return the response as a JSON array of these objects. Do not include markdown blocks or any text outside of the JSON array. Ensure questions are unique and high-quality.`;

    try {
        const response = await ai.models.generateContent({
            model: "gemini-2.0-flash",
            contents: prompt,
            config: {
                responseMimeType: "application/json",
            }
        });

        const questions = JSON.parse(response.text);
        if (!Array.isArray(questions) || questions.length === 0) {
            throw new Error("API response is not a valid array");
        }
        return questions.slice(0, count);
    } catch (error) {
        console.warn(`⚠️ Batch generation failed (Attempt ${attempt}/5) for ${topic} (${difficulty}): ${error.message}`);
        if (attempt < 5) {
            const isRateLimit = error.message.includes("429") || error.message.includes("quota") || error.message.includes("limit") || error.status === 429;
            const sleepTime = isRateLimit ? 60000 : 10000;
            if (isRateLimit) {
                console.log(`[Rate Limit] Sleeping for 60s to let the minute rate limit reset...`);
            } else {
                console.log(`[Error] Non-rate-limit error. Sleeping for 10s before retry (Attempt ${attempt}/5)...`);
            }
            await sleep(sleepTime);
            return generateBatchWithRetry(topic, difficulty, count, attempt + 1);
        }
        throw error;
    }
}

async function seed() {
    try {
        // Wait for DB Connection
        await new Promise((resolve) => {
            if (mongoose.connection.readyState === 1) return resolve();
            mongoose.connection.once("open", resolve);
        });
        console.log("Connected to database. Checking question counts per topic...");

        for (const topic of TOPICS) {
            const existingCount = await Question.countDocuments({ topic });
            console.log(`\n=== Topic ${topic}: currently has ${existingCount}/200 questions ===`);

            if (existingCount >= 200) {
                console.log(`Topic ${topic} is already fully seeded. Skipping.`);
                continue;
            }

            const needed = 200 - existingCount;
            const batchesNeeded = Math.ceil(needed / BATCH_SIZE);
            console.log(`Need to generate ${needed} more questions in ${batchesNeeded} batches for ${topic}.`);

            for (let b = 0; b < batchesNeeded; b++) {
                const currentBatchSize = Math.min(BATCH_SIZE, needed - (b * BATCH_SIZE));
                const currentCount = await Question.countDocuments({ topic });
                
                // Determine difficulty distribution based on current count
                let difficulty = "EASY";
                if (currentCount >= 150) {
                    difficulty = "HARD";
                } else if (currentCount >= 75) {
                    difficulty = "MEDIUM";
                }

                console.log(`Generating batch ${b + 1}/${batchesNeeded} (${difficulty}, size ${currentBatchSize}) for ${topic}...`);
                const questions = await generateBatchWithRetry(topic, difficulty, currentBatchSize);

                await Question.insertMany(questions);
                console.log(`Successfully saved ${questions.length} questions. (Topic Total: ${currentCount + questions.length}/200)`);

                await sleep(5000); // 5s delay to prevent rate limits
            }
        }

        const dbCount = await Question.countDocuments();
        console.log(`\n🎉 SEEDING COMPLETED successfully! Total questions in database: ${dbCount}`);
        process.exit(0);
    } catch (err) {
        console.error("\n❌ Seeding Failed:", err);
        process.exit(1);
    }
}

seed();
