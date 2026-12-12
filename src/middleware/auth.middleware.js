import jwt from "jsonwebtoken";
import { renewAuthCookie } from "../utils/auth-token.js";
import prisma from "../config/prisma.js";
import { authenticateApiKey, looksLikeApiKey } from "../services/merchant-api-key.service.js";

const API_KEY_PATH = /^\/api\/orders(\/|\?|$)/;

const JWT_SECRET = process.env.JWT_SECRET;

async function authMiddleware(req, res, next) {
	let token = null;
	const cookieAuthenticated = Boolean(req.cookies?.token);

	// Accept cookie (browser SSR flow) or Authorization header (API clients)
	if (req.cookies && req.cookies.token) {
		token = req.cookies.token;
	} else {
		const authHeader = req.headers.authorization;
		if (authHeader && authHeader.startsWith("Bearer ")) {
			token = authHeader.split(" ")[1];
		}
	}

	if (!token) {
		return res.status(401).json({ error: "Unauthorized" });
	}

	// Merchant API keys (sent as "Authorization: Bearer gd_live_..."). They are
	// meant for a merchant's own server, so they only open the orders API —
	// never account settings, passwords, or the integration screens themselves.
	if (!cookieAuthenticated && looksLikeApiKey(token)) {
		if (!API_KEY_PATH.test(req.originalUrl)) {
			return res.status(403).json({ error: "API keys can only be used with the orders API" });
		}
		try {
			const { user, blocked } = await authenticateApiKey(token);
			if (blocked) return res.status(403).json({ error: "Account is blocked" });
			if (!user) return res.status(401).json({ error: "Invalid API key" });
			req.user = user;
			return next();
		} catch (error) {
			return next(error);
		}
	}

	try {
		const decoded = jwt.verify(token, JWT_SECRET);
		const account = await prisma.user.findUnique({ where: { id: decoded.id }, select: { blocked: true } });
		if (!account || account.blocked) {
			res.clearCookie("token");
			return res.status(403).json({ error: "Account is blocked" });
		}
		req.user = decoded;
		if (cookieAuthenticated) {
			renewAuthCookie(res, decoded);
		}
		next();
	} catch (error) {
		if (error?.name !== "JsonWebTokenError" && error?.name !== "TokenExpiredError") return next(error);
		res.status(401).json({ error: "Invalid token" });
	}
}

export function authorize(...roles) {
	return (req, res, next) => {
		if (!req.user) {
			return res.status(401).json({ error: "Unauthorized" });
		}
		if (!roles.includes(req.user.role)) {
			return res.status(403).json({ error: "Forbidden" });
		}
		next();
	};
}

export default authMiddleware;
