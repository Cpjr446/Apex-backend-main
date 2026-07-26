import "dotenv/config";
import { GoogleGenAI } from "@google/genai";

const apiKey = process.env.GEMINI_API_KEY;
if (!apiKey) {
    console.error("Error: GEMINI_API_KEY is not defined in .env");
    process.exit(1);
}

const ai = new GoogleGenAI({ apiKey });

async function listModels() {
    try {
        console.log("Listing models...");
        const response = await ai.models.list();
        for (const model of response) {
            console.log(`- ${model.name} (methods: ${model.supportedGenerationMethods.join(", ")})`);
        }
    } catch (err) {
        console.error("Failed to list models:", err);
    }
}
listModels();
