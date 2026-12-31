// HTTP layer for admin-reviewed password recovery.
import * as passwordResetService from "./passwordReset.service.js";

export const requestReset = async (req, res) => {
    const r = await passwordResetService.requestReset(req.body);
    res.status(r.status).send(r.body);
};

export const listRequests = async (req, res) => {
    const r = await passwordResetService.listRequests(req.query);
    res.status(r.status).send(r.body);
};

export const reviewRequest = async (req, res) => {
    const r = await passwordResetService.reviewRequest(req.user, req.params.id, req.body);
    res.status(r.status).send(r.body);
};

export const resetPassword = async (req, res) => {
    const r = await passwordResetService.resetPassword(req.body);
    res.status(r.status).send(r.body);
};
