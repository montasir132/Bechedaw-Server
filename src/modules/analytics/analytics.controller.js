// HTTP layer for analytics + page-view tracking.
import * as analyticsService from "./analytics.service.js";

export const overview = async (req, res) => {
    const r = await analyticsService.overview(req.query);
    res.status(r.status).send(r.body);
};

export const track = async (req, res) => {
    const r = await analyticsService.track(req.user, req.body);
    res.status(r.status).send(r.body);
};

export const seller = async (req, res) => {
    const r = await analyticsService.seller(req.user);
    res.status(r.status).send(r.body);
};

export const buyer = async (req, res) => {
    const r = await analyticsService.buyer(req.user);
    res.status(r.status).send(r.body);
};
