import fs from "fs";
import path from "path";
import dotenv from "dotenv";

// Load environment variables from .env
dotenv.config();

const BACKEND_URL = process.env.BACKEND_URL || "http://localhost:8000";
const ADMIN_USER = process.env.ADMIN_USER;
const ADMIN_PASS = process.env.ADMIN_PASS;

async function importQuestions() {
    const args = process.argv.slice(2);
    if (args.length === 0) {
        console.error("Usage: node scripts/importQuestionsApi.js <path-to-questions-json-file>");
        process.exit(1);
    }

    const filePath = path.resolve(args[0]);
    if (!fs.existsSync(filePath)) {
        console.error(`Error: File not found at ${filePath}`);
        process.exit(1);
    }

    let questions;
    try {
        const fileContent = fs.readFileSync(filePath, "utf8");
        questions = JSON.parse(fileContent);
        if (!Array.isArray(questions)) {
            // If it's a single question object, wrap it in an array
            questions = [questions];
        }
    } catch (err) {
        console.error("Error parsing JSON file:", err.message);
        process.exit(1);
    }

    console.log(`Read ${questions.length} questions from ${filePath}`);
    console.log(`Connecting to admin API at: ${BACKEND_URL}`);

    if (!ADMIN_USER || !ADMIN_PASS) {
        console.error("Error: ADMIN_USER or ADMIN_PASS is not defined in .env");
        process.exit(1);
    }

    try {
        // Step 1: Admin Login
        console.log("Logging in as admin...");
        const loginResponse = await fetch(`${BACKEND_URL}/api/admin/login`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ username: ADMIN_USER, password: ADMIN_PASS }),
        });

        if (!loginResponse.ok) {
            const errData = await loginResponse.json().catch(() => ({}));
            throw new Error(`Login failed (${loginResponse.status}): ${errData.message || "Unknown error"}`);
        }

        const { token } = await loginResponse.json();
        console.log("Login successful! Token acquired.");

        // Step 2: Bulk Upload Questions
        console.log(`Uploading ${questions.length} questions via API...`);
        const uploadResponse = await fetch(`${BACKEND_URL}/api/admin/questions/bulk`, {
            method: "POST",
            headers: {
                "Content-Type": "application/json",
                "Authorization": `Bearer ${token}`,
            },
            body: JSON.stringify(questions),
        });

        const uploadData = await uploadResponse.json();
        if (!uploadResponse.ok) {
            throw new Error(`Upload failed (${uploadResponse.status}): ${uploadData.message || "Unknown error"}`);
        }

        console.log("\nSUCCESS!");
        console.log(`Response message: ${uploadData.message}`);
        console.log(`Total questions imported: ${uploadData.count}`);
    } catch (error) {
        console.error("\nError importing questions:", error.message);
        process.exit(1);
    }
}

importQuestions();
