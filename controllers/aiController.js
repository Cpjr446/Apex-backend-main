import { Game } from "../config/Game.js";

export const getMatchAnalysis = async (req, res) => {
    try {
        const { gameId } = req.params;
        const userId = req.user.id;

        const game = await Game.findById(gameId).populate("questions.questionId");
        if (!game || game.status !== "FINISHED") {
            return res.status(400).json({ message: "Game not finished or not found" });
        }

        const player = game.players.find(p => p.userId.toString() === userId);
        if (!player) return res.status(404).json({ message: "Player not found in game" });

        // Calculate stats
        const totalQuestions = game.questions.length;
        const correctAnswers = player.answers.filter(a => a.isCorrect).length;
        const score = player.score;
        const accuracy = totalQuestions > 0 ? Math.round((correctAnswers / totalQuestions) * 100) : 0;

        // 1. Build Match Summary
        let summaryText = "";
        if (player.result === "win") {
            summaryText = `🎉 **Victory!** You played exceptionally well, securing a win on topic **${game.topic}** with a final score of **${score}** and an accuracy of **${accuracy}%**. Great job!`;
        } else if (player.result === "draw") {
            summaryText = `🤝 **It's a Draw!** You matched your opponent's performance on topic **${game.topic}**, finishing with a score of **${score}** and an accuracy of **${accuracy}%**. A solid and competitive effort!`;
        } else {
            summaryText = `💪 **Keep pushing!** You fought hard on topic **${game.topic}**, finishing with a score of **${score}** and an accuracy of **${accuracy}%**. Reviewing your mistakes will help you come back stronger!`;
        }

        // 2. Identify gaps & incorrect explanations
        let gapsText = "";
        const incorrectAnswers = player.answers.filter(a => !a.isCorrect);

        if (incorrectAnswers.length === 0) {
            gapsText = `- **Flawless Execution!** You answered every single question correctly. Your understanding of **${game.topic}** concepts is outstanding!`;
        } else {
            incorrectAnswers.forEach((ans, idx) => {
                const q = game.questions.find(qObj => qObj.questionId._id.toString() === ans.questionId.toString())?.questionId;
                if (q) {
                    const yourAns = ans.answer || "No Answer / Timeout";
                    const correctOption = q.options?.find(o => o.isCorrect)?.text || q.correctAnswer || "N/A";
                    const explanation = q.explanation || "No explanation provided for this question.";
                    
                    gapsText += `\n**Question ${idx + 1}:** *${q.description}*\n`;
                    gapsText += `  - *Your Answer:* \`${yourAns}\`\n`;
                    gapsText += `  - *Correct Answer:* \`${correctOption}\`\n`;
                    gapsText += `  - *Concept Explained:* ${explanation}\n`;
                }
            });
        }

        // 3. Actionable Pro Tips
        let tipsText = "";
        if (accuracy === 100) {
            tipsText = `- **Increase Speed:** Try lock-in answers even faster to score maximum speed bonuses next time!\n- **Level Up Difficulty:** Challenge harder opponents or bots to push your problem-solving limits.`;
        } else if (accuracy >= 70) {
            tipsText = `- **Review Explanations:** Read the concepts for the questions you missed to eliminate minor misunderstandings.\n- **Speed vs. Accuracy:** Take an extra 2-3 seconds to double-check options before committing.`;
        } else {
            tipsText = `- **Focus on Fundamentals:** Go back to the core study material of **${game.topic}** before queueing again.\n- **Bot Practice:** Practice on Easy/Medium bot difficulty to build confidence and steady pacing.`;
        }

        // Combine into clean Markdown format
        const analysisMarkdown = `### 🏆 Match Summary
${summaryText}

### 📖 Key Concept Gaps & Explanations
Here is the review of the concepts you missed:
${gapsText}

### 💡 Pro Tips for Next Match
${tipsText}`;

        return res.json({ analysis: analysisMarkdown });
    } catch (err) {
        console.error("Local Analysis Error:", err);
        return res.status(500).json({ message: "Failed to generate match analysis" });
    }
};
