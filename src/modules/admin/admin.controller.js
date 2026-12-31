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
    const r = await adminService.promoteToSeller(req.params.id, req.user);
    res.status(r.status).send(r.body);
};

export const suspendSeller = async (req, res) => {
    const r = await adminService.suspendSeller(req.params.id, req.body, req.user);
    res.status(r.status).send(r.body);
};

export const updateUserRole = async (req, res) => {
    const r = await adminService.updateUserRole(req.user, req.params.id, req.body);
    res.status(r.status).send(r.body);
};

export const getAuditLogs = async (req, res) => {
    const r = await adminService.listAuditLogs(req.query);
    res.status(r.status).send(r.body);
};
