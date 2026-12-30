// HTTP layer for orders: reads req, calls the service, sends its answer.
import * as ordersService from "./orders.service.js";

export const myOrders = async (req, res) => {
    const r = await ordersService.myOrders(req.user, req.query);
    res.status(r.status).send(r.body);
};

export const details = async (req, res) => {
    const r = await ordersService.details(req.user, req.params.id);
    res.status(r.status).send(r.body);
};

export const cancel = async (req, res) => {
    const r = await ordersService.cancel(req.user, req.params.id);
    res.status(r.status).send(r.body);
};

export const markDelivered = async (req, res) => {
    const r = await ordersService.markDelivered(req.user, req.params.id);
    res.status(r.status).send(r.body);
};

export const sellerOrders = async (req, res) => {
    const r = await ordersService.sellerOrders(req.user, req.query);
    res.status(r.status).send(r.body);
};

export const updateStatus = async (req, res) => {
    const r = await ordersService.updateStatus(req.user, req.params.id, req.body);
    res.status(r.status).send(r.body);
};

export const adminList = async (req, res) => {
    const r = await ordersService.adminList(req.query);
    res.status(r.status).send(r.body);
};
