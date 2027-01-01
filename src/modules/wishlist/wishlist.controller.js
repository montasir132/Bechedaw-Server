// HTTP layer for the wishlist.
import * as wishlistService from "./wishlist.service.js";

export const toggle = async (req, res) => {
    const r = await wishlistService.toggle(req.user, req.body);
    res.status(r.status).send(r.body);
};

export const list = async (req, res) => {
    const r = await wishlistService.list(req.user, req.query);
    res.status(r.status).send(r.body);
};
