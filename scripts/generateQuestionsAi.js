import fs from "fs";
import path from "path";
import dotenv from "dotenv";
import { GoogleGenAI } from "@google/genai";

// Load environment variables from .env
dotenv.config();

const apiKey = process.env.GEMINI_API_KEY;
if (!apiKey) {
    console.error("Error: GEMINI_API_KEY is not defined in .env");
    process.exit(1);
}

const ai = new GoogleGenAI({ apiKey });

async function generateQuestions() {
    const args = process.argv.slice(2);
    const topic = args[0] || "DSA";
    const difficulty = args[1] || "MEDIUM";
    const count = parseInt(args[2] || "5", 10);
    const outputFile = args[3] || "scripts/generated_questions.json";

    const validTopics = ["DSA", "OOPS", "OS", "DBMS", "CN", "Digital", "Analog", "Signals", "COA", "C_Prog"];
    const validDifficulties = ["EASY", "MEDIUM", "HARD"];

    if (!validTopics.includes(topic)) {
        console.error(`Error: Invalid topic "${topic}". Valid topics: ${validTopics.join(", ")}`);
        process.exit(1);
    }

    if (!validDifficulties.includes(difficulty)) {
        console.error(`Error: Invalid difficulty "${difficulty}". Valid difficulties: ${validDifficulties.join(", ")}`);
        process.exit(1);
    }

    console.log(`Generating ${count} ${difficulty} questions for topic: ${topic}...`);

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
  "timeLimit": ${difficulty === "EASY" ? 15 : difficulty === "MEDIUM" ? 30 : 45},
  "points": 100,
  "tags": ["tag1", "tag2"]
}

Return the response as a JSON array of these objects. Do not include markdown blocks or any text outside of the JSON array.`;

    try {
        const response = await ai.models.generateContent({
            model: "gemini-2.5-flash",
            contents: prompt,
            config: {
                responseMimeType: "application/json",
            }
        });

        const text = response.text;
        const questions = JSON.parse(text);

        if (!Array.isArray(questions)) {
            throw new Error("API did not return a JSON array");
        }

        const absoluteOutputPath = path.resolve(outputFile);
        fs.writeFileSync(absoluteOutputPath, JSON.stringify(questions, null, 2), "utf8");

        console.log(`\nSUCCESS! Generated ${questions.length} questions.`);
        console.log(`Saved to: ${absoluteOutputPath}`);
        console.log(`\nTo import them via API, run:`);
        console.log(`BACKEND_URL=http://localhost:8000 node scripts/importQuestionsApi.js ${outputFile}`);

    } catch (error) {
        console.error("Error generating questions:", error.message);
        process.exit(1);
    }
}

generateQuestions();
