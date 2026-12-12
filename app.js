import express from "express";
import cors from "cors";
import compression from "compression";
import cookieParser from "cookie-parser";
import helmet from "helmet";
import rateLimit from "express-rate-limit";
import csrf from "csurf";
import swaggerUi from "swagger-ui-express";
import YAML from "yamljs";
import "dotenv/config";
import { fileURLToPath } from "url";
import { resolve } from "path";

import authRoutes from "./src/routes/auth.routes.js";
import userRoutes from "./src/routes/user.routes.js";
import locationRoutes from "./src/routes/location.routes.js";
import orderRoutes from "./src/routes/order.routes.js";
import driverRoutes from "./src/routes/driver.routes.js";
import financeRoutes from "./src/routes/finance.routes.js";
import collectionRoutes from './src/routes/collection.routes.js';
import paymentRoutes from './src/routes/payment.routes.js';
import returnRoutes from './src/routes/return.routes.js';


import { login, getMe, logout } from "./src/controllers/auth.controller.js";
import {
	getMerchants,
	getMerchantByUsername,
} from "./src/controllers/user/index.js";
import { getAnalytics } from "./src/controllers/analytics.controller.js";
import analyticsReportRoutes from "./src/routes/analytics-report.routes.js";
import notificationRoutes from "./src/routes/notification.routes.js";
import communicationRoutes from "./src/routes/communication.routes.js";
import trackingRoutes from "./src/routes/tracking.routes.js";
import { shopifyWebhookRouter, shopifyConnectionRouter } from "./src/routes/shopify.routes.js";
import { wooWebhookRouter, wooConnectionRouter } from "./src/routes/woocommerce.routes.js";
import merchantApiRoutes from "./src/routes/merchant-api.routes.js";
import { startWebhookWorker } from "./src/services/merchant-webhook.service.js";
import dispatchRoutes from "./src/routes/dispatch.routes.js";
import manifestRoutes from "./src/routes/manifest.routes.js";
import cashEntriesRoutes from "./src/routes/cash-entries.routes.js";
import {
	getFinancePageData,
	createFinanceTransaction,
	createFinanceExpense,
	getFinanceAudit,
} from "./src/controllers/finance.controller.js";
import { pageAuth } from "./src/middleware/page-auth.middleware.js";
import authMiddleware, { authorize } from "./src/middleware/auth.middleware.js";
import sanitizeRequest from "./src/middleware/sanitizer.middleware.js";

import {
	getAdminPageData,
	getOrdersPageData,
	getUsersPageData,
	getSettingsPageData,
	getCollectPageData,
	getPayPageData,
	getReturnPageData,
	getDriverPageData,
	getMerchantPageData,
	getTrackPageData,
	getManifestPageData,
} from "./src/services/page-data.service.js";
import {
	deleteUserSSR,
	addAdminSSR,
	addDriverSSR,
	addMerchantSSR,
	updateMerchantSSR,
} from "./src/controllers/user/index.js";

import prisma from "./src/config/prisma.js";
import { addLocationSSR } from "./src/controllers/location.controller.js";
import seedLocations from "./src/services/seedLocations.service.js";
import seedSuperAdmin from "./src/services/seedSuperAdmin.service.js";
import errorHandler from "./src/middleware/error.middleware.js";
import requestLogger from "./src/middleware/request-logger.middleware.js";
import asyncHandler from "./src/middleware/asyncHandler.js";
import { createPaymentSSR } from "./src/controllers/payment.controller.js";
import validateRequest from "./src/middleware/validation.middleware.js";
import {
	createCollectionValidators,
	createPaymentValidators,
} from "./src/middleware/validators.js";
import { createOrderSSR } from "./src/controllers/order/index.js";

const PORT = process.env.PORT || 3000;

function createApp() {
	const app = express();

	app.set("trust proxy", 1);

	app.set("view engine", "pug");
	app.set("views", resolve("src/views"));

	app.use(compression());
	app.use(express.json({
		// Shopify and WooCommerce sign the exact bytes they send, so keep them for HMAC checks.
		verify: (req, _res, buf) => {
			if (/^\/api\/integrations\/(shopify|woocommerce)\/webhook\//.test(req.originalUrl)) req.rawBody = buf;
		},
	}));
	app.use(express.urlencoded({ extended: true }));
	app.use(cookieParser());

	// Request logger (adds X-Request-Id and logs basic request metadata)
	app.use(requestLogger);

	// Security middleware with comprehensive headers
	app.use(
		helmet({
			contentSecurityPolicy: {
				directives: {
					defaultSrc: ["'self'"],
					scriptSrc: [
						"'self'",
						"'unsafe-inline'",
						"https://cdn.tailwindcss.com",
						"https://cdn.jsdelivr.net",
					],
					scriptSrcAttr: ["'unsafe-inline'"],
					styleSrc: [
						"'self'",
						"'unsafe-inline'",
						"https://fonts.googleapis.com",
						"https://cdn.tailwindcss.com",
						"https://unpkg.com",
						"https://cdnjs.cloudflare.com",
					],
					fontSrc: [
						"'self'",
						"https://fonts.gstatic.com",
						"https://unpkg.com",
						"https://cdnjs.cloudflare.com",
					],
					connectSrc: ["'self'", "https://cdn.jsdelivr.net", "https://tile.openstreetmap.org"],
					imgSrc: ["'self'", "data:", "https://flagcdn.com", "https://tile.openstreetmap.org"],
					frameSrc: ["'none'"],
				},
			},
			frameGuard: { action: "deny" }, // Prevent clickjacking
			xssFilter: true,
			noSniff: true, // Prevent MIME sniffing
			referrerPolicy: { policy: "strict-origin-when-cross-origin" },
		}),
	);

	const apiLimiter = rateLimit({
		windowMs: 5 * 60 * 1000, // 5 minutes
		max: 600, // limit each IP to 600 requests per windowMs
		standardHeaders: true,
		legacyHeaders: false,
		message: { error: "Too many requests, please try again later." },
	});
	app.use("/api/", apiLimiter);

	// Strict rate limiter for login endpoint (prevent brute force)
	const loginLimiter = rateLimit({
		windowMs: 5 * 60 * 1000, // 5 minutes
		max: 15, // limit each IP to 15 login attempts per windowMs
		message: { error: "Too many login attempts, please try again after 5 minutes" },
		standardHeaders: true,
		legacyHeaders: false,
		skip: (req) => req.method !== "POST", // only count POST requests
	});
	// app.use("/login", loginLimiter);
	// app.use("/api/auth/login", loginLimiter);

	// CSRF protection - use cookie-based tokens
	const csrfProtection = csrf({
		cookie: {
			httpOnly: true,
			sameSite: "strict",
			secure: process.env.NODE_ENV === "production",
		},
	});

	// Short cache + revalidation: filenames are not hashed, so avoid stale JS/CSS
	const staticOpts = { maxAge: "1h", etag: true };
	// Theme assets are edited in place: always revalidate via ETag
	app.use("/assets/themes", express.static(resolve("src/public/assets/themes"), { maxAge: 0, etag: true }));
	app.use("/assets", express.static(resolve("src/public/assets"), staticOpts));
	app.use("/css", express.static(resolve("src/public/css"), staticOpts));
	app.use("/js", express.static(resolve("src/public/js"), staticOpts));
	app.use("/components", express.static(resolve("src/public/components"), staticOpts));

	// Restrict CORS to allowed origins
	const allowedOrigins = [
		"https://www.godelivery-lb.com",
		"https://godelivery-lb.com",
	];

	app.use(
		cors({
			origin: (origin, callback) => {
				// Allow requests without an Origin header
				if (!origin) {
					return callback(null, true);
				}

				// Production website
				if (allowedOrigins.includes(origin)) {
					return callback(null, true);
				}

				// Flutter Web development
				if (
					/^http:\/\/localhost:\d+$/.test(origin) ||
					/^http:\/\/127\.0\.0\.1:\d+$/.test(origin)
				) {
					return callback(null, true);
				}

				console.error("❌ CORS blocked origin:", origin);

				return callback(new Error("Not allowed by CORS"));
			},
			credentials: true,
			methods: ["GET", "POST", "PUT", "DELETE", "PATCH", "OPTIONS"],
			allowedHeaders: ["Content-Type", "Authorization"],
		})
	);
//Public pages ────────────────────────────────────────────────────────

	app.get(
		["/", "/signin", "/login", "/index.html", "/signin.html"],
		(req, res) => {
			res.render("public/index", { title: "Go Delivery" });
		},
	);

	app.get(["/about", "/about.html"], (req, res) => {
		res.render("public/about", { title: "About | Go Delivery" });
	});

	app.get(
		["/track", "/track.html"],
		asyncHandler(async (req, res) => {
			const data = await getTrackPageData(req.query.id);
			res.render("public/track", {
				title: "Track Order | Go Delivery",
				initData: JSON.stringify(data),
			});
		}),
	);

	app.get("/reset-password", (req, res) => {
		res.render("public/reset-password", {
			title: "Reset Password | Go Delivery",
		});
	});

	// ─── SEO ─────────────────────────────────────────────────────────────────

	// Only the publicly reachable pages belong in the sitemap. Everything behind
	// pageAuth is excluded, as is /reset-password — a one-off utility page that
	// should never be indexed.
	const SITEMAP_PAGES = [
		{ path: "/", changefreq: "weekly", priority: "1.0" },
		{ path: "/about", changefreq: "monthly", priority: "0.8" },
		{ path: "/track", changefreq: "weekly", priority: "0.8" },
	];

	const escapeXml = (value) =>
		String(value).replace(
			/[&<>"']/g,
			(ch) =>
				({
					"&": "&amp;",
					"<": "&lt;",
					">": "&gt;",
					'"': "&quot;",
					"'": "&apos;",
				})[ch],
		);

	app.get("/sitemap.xml", (req, res) => {
		// APP_URL is the canonical origin when set (it already backs password
		// reset links); otherwise fall back to whatever host served the request.
		const baseUrl = escapeXml(
			(process.env.APP_URL || `${req.protocol}://${req.get("host")}`).replace(
				/\/+$/,
				"",
			),
		);

		const urls = SITEMAP_PAGES.map(
			({ path, changefreq, priority }) =>
				[
					"\t<url>",
					`\t\t<loc>${baseUrl}${path}</loc>`,
					`\t\t<changefreq>${changefreq}</changefreq>`,
					`\t\t<priority>${priority}</priority>`,
					"\t</url>",
				].join("\n"),
		).join("\n");

		res.type("application/xml").send(
			[
				'<?xml version="1.0" encoding="UTF-8"?>',
				'<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">',
				urls,
				"</urlset>",
				"",
			].join("\n"),
		);
	});

	// ─── Auth ────────────────────────────────────────────────────────────────

	app.post("/login", csrfProtection, login);
	app.post("/logout", csrfProtection, logout);
	app.get("/logout", logout);

	// ─── Protected SSR pages ─────────────────────────────────────────────────

	app.get(
		["/admin", "/admin.html"],
		pageAuth("admin"),
		asyncHandler(async (req, res) => {
			const data = await getAdminPageData();
			res.render("admin/admin", {
				title: "Admin Dashboard | Go Delivery",
				initData: JSON.stringify(data),
				currentUser: req.user,
			});
		}),
	);

	app.get(
		["/orders", "/orders.html"],
		pageAuth("admin"),
		csrfProtection,
		asyncHandler(async (req, res) => {
			const data = await getOrdersPageData();
			res.render("admin/orders", {
				title: "Orders Management | Go Delivery",
				initData: JSON.stringify(data),
				currentUser: req.user,
				csrfToken: req.csrfToken(),
			});
		}),
	);

	app.get(
		"/dispatch",
		pageAuth("admin"),
		csrfProtection,
		(req, res) => res.render("admin/dispatch", {
			title: "Dispatch Planning | Go Delivery",
			currentUser: req.user,
			csrfToken: req.csrfToken(),
		}),
	);

	app.get(
		"/manifest",
		pageAuth("admin"),
		asyncHandler(async (req, res) => {
			const data = await getManifestPageData();
			const safeInitData = JSON.stringify(data).replace(/[<>&\u2028\u2029]/g, (character) => ({
				"<": "\\u003c",
				">": "\\u003e",
				"&": "\\u0026",
				"\u2028": "\\u2028",
				"\u2029": "\\u2029",
			})[character]);
			res.render("admin/manifest", {
				title: "Driver Manifest | Go Delivery",
				initData: safeInitData,
				currentUser: req.user,
			});
		}),
	);

	app.get(
		"/cash-ledger",
		pageAuth("admin"),
		(req, res) =>
			res.render("admin/cash-ledger", {
				title: "Cash Ledger | Go Delivery",
				currentUser: req.user,
			}),
	);

	app.get(
		"/live-tracking",
		pageAuth("admin"),
		(req, res) => res.render("admin/live-tracking", {
			title: "Live Driver Tracking | Go Delivery",
			currentUser: req.user,
		}),
	);

	app.get(
		["/users", "/users.html"],
		pageAuth("admin"),
		csrfProtection,
		asyncHandler(async (req, res) => {
			const data = await getUsersPageData();
			res.render("admin/users", {
				title: "Users Management | Go Delivery",
				initData: JSON.stringify(data),
				currentUser: req.user,
				csrfToken: req.csrfToken(),
			});
		}),
	);

	app.get(
		["/analytics", "/analytics.html"],
		pageAuth("admin"),
		(req, res) => {
			// Data is loaded client-side from GET /api/analytics (server-aggregated)
			res.render("admin/analytics", {
				title: "Analytics | Go Delivery",
				initData: "{}",
				currentUser: req.user,
			});
		},
	);

	app.get(
		["/settings", "/settings.html"],
		pageAuth("admin"),
		csrfProtection,
		asyncHandler(async (req, res) => {
			const data = await getSettingsPageData();
			res.render("admin/settings", {
				title: "Settings | Go Delivery",
				initData: JSON.stringify(data),
				currentUser: req.user,
				csrfToken: req.csrfToken(),
			});
		}),
	);

	app.get(
		["/finance", "/finance.html"],
		pageAuth("admin"),
		asyncHandler(async (req, res) => {
			const data = await getFinancePageData();
			res.render("admin/finance", {
				title: "Finance Center | Go Delivery",
				initData: JSON.stringify(data),
				financeData: data,
				currentUser: req.user,
			});
		}),
	);

	app.get(
		["/collect", "/collect.html"],
		pageAuth("admin"),
		csrfProtection,
		asyncHandler(async (req, res) => {
			const selectedDriver = req.query.driver || "";
			const data = await getCollectPageData(selectedDriver);
			const success = req.query.success === "1";
			const error = req.query.error || null;
			res.render("admin/collect", {
				title: "Collect Money | Go Delivery",
				initData: JSON.stringify(data),
				pageData: data,
				currentUser: req.user,
				selectedDriver,
				success,
				error,
				csrfToken: req.csrfToken(),
			});
		}),
	);

	// Handle SSR POST collection submissions
	app.post(
		"/collect",
		pageAuth("admin"),
		csrfProtection,
		createCollectionValidators,
		validateRequest,
		asyncHandler(async (req, res) => {
			// Delegate to controller logic for creating collection server-side
			const { createCollectionSSR } =
				await import("./src/controllers/collection.controller.js");
			await createCollectionSSR(req, res);
		}),
	);

	// Server-side create order (SSR) — replaces client API create
	app.post(
		"/orders",
		pageAuth("admin"),
		csrfProtection,
		asyncHandler(async (req, res) => {
			await createOrderSSR(req, res);
		}),
	);

	// SSR user delete (from users UI)
	app.post(
		"/users/delete",
		pageAuth("admin"),
		csrfProtection,
		asyncHandler(async (req, res) => {
			await deleteUserSSR(req, res);
		}),
	);

	app.post(
		"/users/add-admin",
		pageAuth("admin"),
		csrfProtection,
		asyncHandler(async (req, res) => {
			await addAdminSSR(req, res);
		}),
	);

	app.post(
		"/users/add-driver",
		pageAuth("admin"),
		csrfProtection,
		asyncHandler(async (req, res) => {
			await addDriverSSR(req, res);
		}),
	);

	app.post(
		"/users/add-merchant",
		pageAuth("admin"),
		csrfProtection,
		asyncHandler(async (req, res) => {
			await addMerchantSSR(req, res);
		}),
	);

	// SSR add location from settings page
	app.post(
		"/settings/add-location",
		pageAuth("admin"),
		csrfProtection,
		asyncHandler(async (req, res) => {
			await addLocationSSR(req, res);
		}),
	);

	// SSR update merchant delivery charges from settings page
	app.post(
		"/settings/update-charges",
		pageAuth("admin"),
		csrfProtection,
		asyncHandler(async (req, res) => {
			await updateMerchantSSR(req, res);
		}),
	);

	app.get(
		["/pay", "/pay.html"],
		pageAuth("admin"),
		csrfProtection,
		asyncHandler(async (req, res) => {
			const selectedMerchant = req.query.merchant || "";
			const data = await getPayPageData(selectedMerchant);
			res.render("admin/pay", {
				title: "Pay Merchants | Go Delivery",
				initData: JSON.stringify(data),
				pageData: data,
				currentUser: req.user,
				selectedMerchant,
				success: req.query.success === "1",
				error: req.query.error || null,
				csrfToken: req.csrfToken(),
			});
		}),
	);

	app.post(
		"/pay",
		pageAuth("admin"),
		csrfProtection,
		createPaymentValidators,
		validateRequest,
		asyncHandler(createPaymentSSR),
	);

	app.get(
		["/return", "/return.html"],
		pageAuth("admin"),
		csrfProtection,
		asyncHandler(async (req, res) => {
			const selectedMerchant = req.query.merchant || "";
			const data = await getReturnPageData(selectedMerchant);
			res.render("admin/return", {
				title: "Return Orders | Go Delivery",
				initData: JSON.stringify(data),
				pageData: data,
				currentUser: req.user,
				selectedMerchant,
				success: req.query.success === "1",
				error: req.query.error || null,
				csrfToken: req.csrfToken(),
			});
		}),
	);

	app.get(
		["/driver", "/driver.html"],
		pageAuth("driver"),
		csrfProtection,
		asyncHandler(async (req, res) => {
			const data = await getDriverPageData(req.user.username);
			res.render("dashboards/driver", {
				title: "Driver Dashboard | Go Delivery",
				initData: JSON.stringify(data),
				currentUser: req.user,
				csrfToken: req.csrfToken(),
			});
		}),
	);

	app.get(
		["/merchant", "/merchant.html"],
		pageAuth("merchant"),
		asyncHandler(async (req, res) => {
			const data = await getMerchantPageData(req.user.username);
			res.render("dashboards/merchant", {
				title: "Merchant Dashboard | Go Delivery",
				initData: JSON.stringify(data),
				currentUser: req.user,
			});
		}),
	);

	// ─── REST API ────────────────────────────────────────────────────────────

	// Health endpoints
	app.get("/health", (req, res) => res.status(200).json({ status: "ok" }));

	app.get("/ready", async (req, res) => {
		try {
			await prisma.$queryRaw`SELECT 1`;
			return res.json({ ready: true });
		} catch (error) {
			console.error("Readiness check failed:", error.message);
			// Don't leak DB/connection details to clients
			return res.status(503).json({ ready: false });
		}
	});

	app.use("/api/integrations/shopify", shopifyWebhookRouter);
	app.use("/api/integrations/woocommerce", wooWebhookRouter);

	// Apply request sanitizer to all API routes
	app.use("/api/", sanitizeRequest);

	app.use("/api/auth", authRoutes);
	app.use("/api/users", userRoutes);
	app.use("/api/locations", locationRoutes);
	app.use("/api/orders", orderRoutes);
	app.use("/api/drivers", driverRoutes);
	app.use("/api/finance", financeRoutes);
	app.use('/api/collections', collectionRoutes);
	app.use('/api/payments', paymentRoutes);
	app.use('/api/returns', returnRoutes);
	app.use('/api/analytics', analyticsReportRoutes);
	app.use('/api/notifications', notificationRoutes);
	app.use('/api/communications', communicationRoutes);
	const csrfCookieMutations = (req, res, next) => {
		if (
			req.method !== "GET" &&
			req.cookies?.token &&
			!req.headers.authorization?.startsWith("Bearer ")
		) {
			return csrfProtection(req, res, next);
		}
		return next();
	};
	app.use('/api/tracking', csrfCookieMutations, trackingRoutes);
	app.use('/api/dispatch', csrfCookieMutations, dispatchRoutes);
	app.use('/api/integrations/shopify', shopifyConnectionRouter);
	app.use('/api/integrations/woocommerce', wooConnectionRouter);
	app.use('/api/integrations/developer', merchantApiRoutes);
	app.use("/api/manifest", manifestRoutes);
	app.use("/api/cash-entries", cashEntriesRoutes);

	app.get("/api/me", authMiddleware, getMe);
	app.get(
		"/api/analytics",
		authMiddleware,
		authorize("admin"),
		asyncHandler(getAnalytics),
	);
	app.get("/api/merchants", authMiddleware, authorize("admin"), getMerchants);
	app.get(
		"/api/merchants/:username",
		authMiddleware,
		authorize("admin"),
		getMerchantByUsername,
	);
	app.get(
		"/api/finance/audit",
		authMiddleware,
		authorize("admin"),
		asyncHandler(getFinanceAudit),
	);
	app.post(
		"/api/finance/transactions",
		authMiddleware,
		authorize("admin"),
		asyncHandler(createFinanceTransaction),
	);
	app.post(
		"/api/finance/expenses",
		authMiddleware,
		authorize("admin"),
		asyncHandler(createFinanceExpense),
	);

	// ─── 404 ─────────────────────────────────────────────────────────────────

	// Dev-only Swagger UI serving the OpenAPI spec
	if (process.env.NODE_ENV !== "production") {
		try {
			const specPath = resolve("docs/openapi.yaml");
			const swaggerDocument = YAML.load(specPath);
			app.use(
				"/docs/api",
				swaggerUi.serve,
				swaggerUi.setup(swaggerDocument),
			);
			console.log("Mounted Swagger UI at /docs/api (dev-only)");
		} catch (err) {
			console.error("Failed to load OpenAPI spec for Swagger UI:", err);
		}
	}

	app.use((req, res) => {
		if (req.path.startsWith("/api/")) {
			return res.status(404).json({ error: "Not found" });
		}
		res.status(404).render("public/index", {
			title: "Not Found | Go Delivery",
		});
	});

	// Global error handler (must be after all routes and handlers)
	app.use(errorHandler);

	return app;
}

async function start() {
	try {
		await prisma.$connect();
		await prisma.$queryRaw`SELECT 1`;
		console.log("✅ PostgreSQL connected");
		await seedLocations();
		await seedSuperAdmin();
		startWebhookWorker();
	} catch (error) {
		console.warn(
			"PostgreSQL connection failed — continuing without database-backed features:",
			error.message,
		);
	}

	const app = createApp();
	app.listen(PORT, "0.0.0.0", () => {
		console.log(`Server running on port ${PORT}`);
	});
}

const currentFilePath = fileURLToPath(import.meta.url);
const entryFilePath = process.argv[1] ? resolve(process.argv[1]) : "";

function validateEnv() {
	const required = ["JWT_SECRET", "DATABASE_URL"];
	const missing = required.filter((k) => !process.env[k]);
	if (missing.length) {
		console.error(
			`FATAL: Missing required environment variable(s): ${missing.join(", ")}`,
		);
		process.exit(1);
	}
}

if (currentFilePath === entryFilePath) {
	validateEnv();
	if (!process.env.NODE_ENV) process.env.NODE_ENV = "development";

	process.on("unhandledRejection", (err) => {
		console.error("Unhandled Rejection:", err);
		process.exit(1);
	});
	process.on("uncaughtException", (err) => {
		console.error("Uncaught Exception:", err);
		process.exit(1);
	});

	console.log(
		`Starting GoDelivery-lb in ${process.env.NODE_ENV} mode on port ${PORT}`,
	);

	start().catch((err) => {
		console.error("Startup failed:", err);
		process.exit(1);
	});
}

export default createApp;
