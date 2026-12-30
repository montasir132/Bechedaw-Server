// HTTP layer for analytics.
import * as analyticsService from "./analytics.service.js";

export const overview = async (req, res) => {
    const r = await analyticsService.overview(req.query);
    res.status(r.status).send(r.body);
};
