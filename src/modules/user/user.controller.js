// HTTP layer for profiles: reads req, calls the service, sends its answer.
import * as userService from "./user.service.js";

export const getProfile = async (req, res) => {
    const r = await userService.getProfile(req.user, req.query);
    res.status(r.status).send(r.body);
};

export const updateProfile = async (req, res) => {
    const r = await userService.updateProfile(req.user, req.body);
    res.status(r.status).send(r.body);
};
