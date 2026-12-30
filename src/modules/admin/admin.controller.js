// HTTP layer for admin endpoints: reads req, calls the service, sends its answer.
import * as adminService from "./admin.service.js";

export const getUsers = async (req, res) => {
    const r = await adminService.listUsers(req.query);
    res.status(r.status).send(r.body);
};

export const blockUser = async (req, res) => {
    const r = await adminService.blockUser(req.user, req.params.id, req.body);
    res.status(r.status).send(r.body);
};

export const promoteToSeller = async (req, res) => {
    const r = await adminService.promoteToSeller(req.params.id);
    res.status(r.status).send(r.body);
};

export const suspendSeller = async (req, res) => {
    const r = await adminService.suspendSeller(req.params.id, req.body);
    res.status(r.status).send(r.body);
};
