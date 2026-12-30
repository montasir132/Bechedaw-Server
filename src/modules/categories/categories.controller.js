// HTTP layer for categories: reads req, calls the service, sends its answer.
import * as categoriesService from "./categories.service.js";

export const listActive = async (req, res) => {
    const r = await categoriesService.listActive();
    res.status(r.status).send(r.body);
};

export const listAll = async (req, res) => {
    const r = await categoriesService.listAll();
    res.status(r.status).send(r.body);
};

export const create = async (req, res) => {
    const r = await categoriesService.create(req.body);
    res.status(r.status).send(r.body);
};

export const update = async (req, res) => {
    const r = await categoriesService.update(req.params.id, req.body);
    res.status(r.status).send(r.body);
};

export const remove = async (req, res) => {
    const r = await categoriesService.remove(req.params.id);
    res.status(r.status).send(r.body);
};
