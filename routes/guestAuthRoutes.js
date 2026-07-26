import express from "express";
import { findOrCreateOAuthUser } from "../utils/findOrCreateUser.js";
import { generateToken } from "../utils/jwt.js";

const router = express.Router();

router.get("/", async (req, res) => {
  try {
    let guestId = req.query.guestId;
    if (!guestId) {
      guestId = "guest_" + Math.random().toString(36).substring(2, 15);
    }
    
    const cleanId = guestId.replace(/^guest_/, "");

    const user = await findOrCreateOAuthUser({
      email: `guest_${cleanId}@apex.local`,
      name: `ApexGuest_${cleanId.substring(0, 6)}`,
      avatar: `https://api.dicebear.com/7.x/bottts/svg?seed=ApexGuest_${cleanId}`,
      provider: "guest",
      providerId: `guest_${cleanId}`,
    });

    const token = generateToken(user);
    const redirectUrl = `${process.env.FRONTEND_URL}/oauth-success?token=${token}`;
    console.log(`[GuestAuth] Authenticated guest user (${cleanId}). Redirecting to: ${redirectUrl}`);
    res.redirect(redirectUrl);
  } catch (error) {
    console.error("Guest login error:", error);
    res.status(500).send("Guest login failed");
  }
});

export default router;
