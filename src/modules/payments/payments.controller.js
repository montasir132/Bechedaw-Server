// HTTP layer for payments: reads req, calls the service, sends its answer.
import * as paymentsService from "./payments.service.js";

export const createCheckout = async (req, res) => {
    const r = await paymentsService.createCheckout(req.user, req.body);
    res.status(r.status).send(r.body);
};

export const verifyOrderPayment = async (req, res) => {
    const r = await paymentsService.verifyOrderPayment(req.user, req.body);
    res.status(r.status).send(r.body);
};

export const myPayments = async (req, res) => {
    const r = await paymentsService.myPayments(req.user, req.query);
    res.status(r.status).send(r.body);
};

export const adminList = async (req, res) => {
    const r = await paymentsService.adminList(req.query);
    res.status(r.status).send(r.body);
};

export const refundOrder = async (req, res) => {
    const r = await paymentsService.refundOrder(req.user, req.params.id);
    res.status(r.status).send(r.body);
};
