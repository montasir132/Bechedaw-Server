// HTTP layer for website feedback.
import * as feedbackService from "./feedback.service.js";

export const create = async (req, res) => {
    const r = await feedbackService.create(req.user, req.body);
    res.status(r.status).send(r.body);
};

export const list = async (req, res) => {
    const r = await feedbackService.list(req.query);
    res.status(r.status).send(r.body);
};
