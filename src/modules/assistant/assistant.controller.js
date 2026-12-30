// HTTP layer for the assistant.
import * as assistantService from "./assistant.service.js";

export const chat = async (req, res) => {
    const r = await assistantService.chat(req.user, req.body);
    res.status(r.status).send(r.body);
};

export const status = async (req, res) => {
    const r = await assistantService.status();
    res.status(r.status).send(r.body);
};
