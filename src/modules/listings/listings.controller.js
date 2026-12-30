// HTTP layer for listings: reads req, calls the service, sends its answer.
import * as listingsService from "./listings.service.js";

export const browse = async (req, res) => {
    const r = await listingsService.browse(req.query);
    res.status(r.status).send(r.body);
};

export const featured = async (req, res) => {
    const r = await listingsService.featured(req.query);
    res.status(r.status).send(r.body);
};

export const details = async (req, res) => {
    const r = await listingsService.details(req.params.id, req.user);
    res.status(r.status).send(r.body);
};

export const create = async (req, res) => {
    const r = await listingsService.create(req.user, req.body);
    res.status(r.status).send(r.body);
};

export const update = async (req, res) => {
    const r = await listingsService.update(req.user, req.params.id, req.body);
    res.status(r.status).send(r.body);
};

export const remove = async (req, res) => {
    const r = await listingsService.remove(req.user, req.params.id);
    res.status(r.status).send(r.body);
};

export const myListings = async (req, res) => {
    const r = await listingsService.myListings(req.user, req.query);
    res.status(r.status).send(r.body);
};

export const adminList = async (req, res) => {
    const r = await listingsService.adminList(req.query);
    res.status(r.status).send(r.body);
};

export const review = async (req, res) => {
    const r = await listingsService.review(req.params.id, req.body);
    res.status(r.status).send(r.body);
};

export const updateStatus = async (req, res) => {
    const r = await listingsService.updateStatus(req.params.id, req.body);
    res.status(r.status).send(r.body);
};

export const adminRemove = async (req, res) => {
    const r = await listingsService.adminRemove(req.params.id);
    res.status(r.status).send(r.body);
};
