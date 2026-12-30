// HTTP layer for subscriptions/Stripe: reads req, calls the service, sends its answer.
import * as subscriptionService from "./subscription.service.js";

export const getSubscription = async (req, res) => {
    const r = await subscriptionService.getSubscription(req.user);
    res.status(r.status).send(r.body);
};

export const verifyCheckout = async (req, res) => {
    const r = await subscriptionService.verifyCheckout(req.user, req.body);
    res.status(r.status).send(r.body);
};

// The webhook body is the RAW Buffer from the express.raw mount (never JSON-parsed).
export const webhook = async (req, res) => {
    const r = await subscriptionService.handleWebhook(req.body, req.headers["stripe-signature"]);
    res.status(r.status).send(r.body);
};

export const getTransactions = async (req, res) => {
    const r = await subscriptionService.listTransactions(req.user, req.query);
    res.status(r.status).send(r.body);
};

export const getSubscriptionPayments = async (req, res) => {
    const r = await subscriptionService.listPayments(req.query);
    res.status(r.status).send(r.body);
};

export const approveSubscriptionPayment = async (req, res) => {
    const r = await subscriptionService.approve(req.user, req.body);
    res.status(r.status).send(r.body);
};

export const rejectSubscriptionPayment = async (req, res) => {
    const r = await subscriptionService.reject(req.user, req.body);
    res.status(r.status).send(r.body);
};

export const refundSubscriptionPayment = async (req, res) => {
    const r = await subscriptionService.refund(req.user, req.body);
    res.status(r.status).send(r.body);
};
