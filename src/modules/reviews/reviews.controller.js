// HTTP layer for reviews.
import * as reviewsService from "./reviews.service.js";

export const create = async (req, res) => {
    const r = await reviewsService.create(req.user, req.body);
    res.status(r.status).send(r.body);
};

export const myReviews = async (req, res) => {
    const r = await reviewsService.myReviews(req.user, req.query);
    res.status(r.status).send(r.body);
};

export const update = async (req, res) => {
    const r = await reviewsService.update(req.user, req.params.id, req.body);
    res.status(r.status).send(r.body);
};

export const remove = async (req, res) => {
    const r = await reviewsService.remove(req.user, req.params.id);
    res.status(r.status).send(r.body);
};

export const reply = async (req, res) => {
    const r = await reviewsService.reply(req.user, req.params.id, req.body);
    res.status(r.status).send(r.body);
};

export const forListing = async (req, res) => {
    const r = await reviewsService.forListing(req.params.id, req.query);
    res.status(r.status).send(r.body);
};

export const forSeller = async (req, res) => {
    const r = await reviewsService.forSeller(req.params.id, req.query);
    res.status(r.status).send(r.body);
};

export const adminList = async (req, res) => {
    const r = await reviewsService.adminList(req.query);
    res.status(r.status).send(r.body);
};
