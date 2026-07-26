import "dotenv/config";
import "../config/database.js";
import mongoose from "mongoose";
import { Question } from "../config/Question.js";

async function count() {
    try {
        await new Promise((resolve) => {
            if (mongoose.connection.readyState === 1) return resolve();
            mongoose.connection.once("open", resolve);
        });

        const topics = ["DSA", "OOPS", "OS", "DBMS", "CN"];
        for (const t of topics) {
            const count = await Question.countDocuments({ topic: t });
            console.log(`${t}: ${count} questions`);
        }
        const total = await Question.countDocuments();
        console.log(`TOTAL: ${total} questions`);
        process.exit(0);
    } catch (err) {
        console.error(err);
        process.exit(1);
    }
}
count();
