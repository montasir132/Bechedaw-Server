// HTTP layer for dashboards: reads req, calls the service, sends its answer.
import * as dashboardService from "./dashboard.service.js";

export const sellerDashboardStats = async (req, res) => {
    const r = await dashboardService.sellerStats(req.user);
    res.status(r.status).send(r.body);
};

export const buyerDashboardStats = async (req, res) => {
    const r = await dashboardService.buyerStats(req.user, req.query);
    res.status(r.status).send(r.body);
};

export const adminDashboardStats = async (req, res) => {
    const r = await dashboardService.adminStats();
    res.status(r.status).send(r.body);
};
