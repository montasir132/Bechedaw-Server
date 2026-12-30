// Assistant endpoints. /chat is open to guests (optionalAuth) so the widget
// works on public pages; per-user-or-IP rate limits keep it cheap.
import express from "express";
import { optionalAuth } from "../../middlewares/authMiddleware.js";
import { handle } from "../../middlewares/errorMiddleware.js";
import { rateLimit, byUser } from "../../utils/rateLimit.js";
import * as assistantController from "./assistant.controller.js";

const router = express.Router();

router.get("/assistantStatus", handle("Could not fetch assistant status", assistantController.status));
router.post(
    "/chat",
    optionalAuth,
    rateLimit({ windowMs: 60_000, max: 20, key: byUser, ns: "chat", message: "You're chatting too fast - please wait a moment." }),
    handle("Could not process message", assistantController.chat)
);

export default router;
