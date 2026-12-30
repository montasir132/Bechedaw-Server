// HTTP layer for seller applications.
import * as sellerApplicationsService from "./sellerApplications.service.js";

export const apply = async (req, res) => {
    const r = await sellerApplicationsService.apply(req.user, req.body);
    res.status(r.status).send(r.body);
};

export const myApplication = async (req, res) => {
    const r = await sellerApplicationsService.myApplication(req.user);
    res.status(r.status).send(r.body);
};

export const adminList = async (req, res) => {
    const r = await sellerApplicationsService.adminList(req.query);
    res.status(r.status).send(r.body);
};

export const adminGet = async (req, res) => {
    const r = await sellerApplicationsService.adminGet(req.params.id);
    res.status(r.status).send(r.body);
};

export const review = async (req, res) => {
    const r = await sellerApplicationsService.review(req.user, req.params.id, req.body);
    res.status(r.status).send(r.body);
};
